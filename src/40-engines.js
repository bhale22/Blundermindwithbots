// ── Can this browser run Stockfish at all? ───────────────────────────────────
// The vendored build needs WebAssembly with fixed-width SIMD (checked against
// the binary: it fails validation with SIMD disabled, and needs nothing newer).
// Without it the worker never reaches readyok, and the bot used to sit silent
// with no word as to why. This is the 31-byte probe wasm-feature-detect uses:
// one function returning i8x16.popcnt(i8x16.splat(0)).
const _SF_SIMD_PROBE = new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,
                                       10,10,1,8,0,65,0,253,15,253,98,11]);
let sfUnsupported = null;   // null | 'wasm' | 'simd' — set by sfBrowserSupport()
function sfBrowserSupport() {
  try {
    if (typeof WebAssembly !== 'object' || typeof WebAssembly.validate !== 'function') return (sfUnsupported = 'wasm');
    if (!WebAssembly.validate(_SF_SIMD_PROBE)) return (sfUnsupported = 'simd');
  } catch (e) { return (sfUnsupported = 'wasm'); }
  return (sfUnsupported = null);
}
function sfUnsupportedText() {
  return 'This browser can’t run the chess engine (it needs WebAssembly ' +
    (sfUnsupported === 'simd' ? 'SIMD' : 'support') +
    '). Try a current Chrome, Edge or Firefox, or a newer device.';
}

// A slow phone can take far longer than a desktop to compile the 7 MB engine,
// and a timeout here is permanent for that move: the old 15 s was within reach
// of an old device. A worker that genuinely fails fires onerror long before this.
const SF_INIT_TIMEOUT_MS = 45000;

function sfInit() {
  // Return same in-flight promise while init is running, so concurrent callers
  // all wait for the same worker rather than each creating their own.
  // On failure the promise is cleared so the next call retries from scratch
  // (same pattern as sfGhostInit — fixes the "worker dead but sfWorker non-null" bug).
  if (_sfInitPromise) return _sfInitPromise;
  if (sfWorker && sfReady) return Promise.resolve();
  if (sfBrowserSupport()) return Promise.reject(new Error('SF unsupported: ' + sfUnsupported));
  // Terminate any stale/errored worker before creating a fresh one
  if (sfWorker) { try { sfWorker.terminate(); } catch(e) {} sfWorker = null; sfReady = false; }
  _sfInitPromise = new Promise(function(resolve, reject) {
    try {
      sfWorker = new Worker(SF_LOCAL);
      sfWorker.onmessage = function(e) {
        var line = e.data;
        if (line === 'uciok')   sfWorker.postMessage('isready');
        // Ready. First a moment's measurement of how fast it runs here (a
        // desktop takes ~20 ms over it), and only then is it the bot's.
        if (_sfBench) { _sfBenchLine(line); return; }
        if (line === 'readyok') {
          if (!sfReady) _sfBenchStart(function () { sfReady = true; resolve(); });
          return;
        }
        // Positions searched so far by the search running now: the speed reading.
        if (_sfGoAt && sfBestmovesOwed === 0 && line.startsWith('info')) _sfNoteNodes(line);
        // Collect MultiPV info lines for the complexity probe.
        // Skip while bestmoves are owed — those info lines belong to a search
        // we already abandoned, not to the current probe.
        if (sfCplxActive && sfBestmovesOwed === 0 && line.startsWith('info') && line.includes('multipv')) {
          sfCplxInfoLines.push(line);
        }
        // The current move search's best line so far, so a search that runs
        // out of time still has an answer (sfGetMove's timeout plays it).
        if (sfPendingResolve && !sfCplxActive && sfBestmovesOwed === 0 && line.startsWith('info')) {
          var pvMatch = / pv ([a-h][1-8][a-h][1-8][qrbn]?)/.exec(line);
          if (pvMatch) sfMovePv = pvMatch[1];
        }
        if (line.startsWith('bestmove')) {
          // Bestmove from an abandoned search — discard it. Without this, a
          // stopped/timed-out search's result resolves the NEXT request with a
          // move computed for a different position.
          if (sfBestmovesOwed > 0) { sfBestmovesOwed--; return; }
          _sfSpeedSampleRunning();
          if (sfCplxActive) {
            // This bestmove closes a probe (complexity or eval-moves), not a
            // normal move request
            sfCplxActive = false;
            sfWorker.postMessage('setoption name MultiPV value 1');
            sfCurrentSkillLevel = -1;
            var probeResult;
            if (sfProbeMode === 'evalmoves') {
              probeResult = _parseEvalMovesScores(sfCplxInfoLines);
              // Free, from lines that were already being thrown away.
              sfMoveComplexity = _parseEvalMovesVolatility(sfCplxInfoLines);
            } else {
              var result = _computeCplxScore(sfCplxInfoLines);
              sfCplxScore = result ? result.cplx : null;
              sfCplxEval  = result ? result.eval  : null;
              probeResult = result;
            }
            sfProbeMode = 'cplx';
            var cplxRes = sfCplxPending;
            sfCplxPending = null;
            if (cplxRes) cplxRes(probeResult);
          } else if (sfPendingResolve) {
            var parts = line.split(' ');
            var move  = parts[1];
            var res   = sfPendingResolve;
            sfPendingResolve = null;
            res(move && move !== '(none)' ? move : null);
          }
        }
      };
      sfWorker.onerror = function(e) { console.warn('Bot SF error:', e); reject(e); };
      sfWorker.postMessage('uci');
      setTimeout(function() { if (!sfReady) reject(new Error('SF timeout')); }, SF_INIT_TIMEOUT_MS);
    } catch(e) { reject(e); }
  });
  // On failure: clear promise and worker so the next call can retry
  _sfInitPromise.catch(function() {
    _sfInitPromise = null;
    if (_sfBench) { clearTimeout(_sfBench.timer); _sfBench = null; }
    if (sfWorker) { try { sfWorker.terminate(); } catch(e) {} }
    sfWorker = null; sfReady = false;
  });
  return _sfInitPromise;
}

// ── How fast this device runs the engine ─────────────────────────────────────
// A tester on a slow computer found the engine's time limits too short for it
// (Nov 2026): they were set on a desktop. So the engine's speed is measured, in
// positions searched per second over the time the page waited (what a time
// limit is up against): once as it starts, on a fixed search, and then from
// every search it finishes, so a computer that slows down as it goes (heat,
// other programs) is caught a move or two later. The speed a limit is planned
// on is a slow one of the last dozen readings (SF_SPEED_QUANTILE), not their
// average, and the limits stretch by half as much again as the slowdown.
//
// The reference is Ben's desktop, Nov 2026, on this build (SF_REF_NPS): 0.9 M,
// what it reads in play. Its clean start-up search runs at 0.9-1.0 M, and the
// 25th percentile of its readings over a game at 0.82-0.9 M (the probe table's
// fresh-hash measurements below ran at ~1.0 M).
const SF_REF_NPS = 900000;
// The start-up search: this position to this depth is the same 19,971
// positions on every run of this build, ~20 ms on the reference desktop. It
// runs three times and the faster of the last two is the reading: the first,
// on a freshly loaded engine, ran at half speed (40 ms on the same desktop,
// 5 page loads of 5), the browser not yet having optimised the engine's code,
// and would have called the desktop 2× slower than itself. About 70 ms on the
// desktop, once, before the engine is the bot's.
const SF_BENCH_FEN = 'r1bq1rk1/pp2bppp/2n1pn2/2pp4/3P4/2PBPN2/PP1N1PPP/R1BQ1RK1 w - - 0 8';
const SF_BENCH_DEPTH = 10;
const SF_BENCH_MAX_MS = 4000;       // stopped there; what it got through is the reading
const SF_BENCH_GRACE_MS = 1500;     // for the stop to be answered
const SF_SPEED_SAMPLES = 12;        // the readings kept
const SF_SPEED_QUANTILE = 0.25;     // the speed planned on: a slow one of them
const SF_SAMPLE_MIN_MS = 60;        // in shorter ones a few ms of messages and hash
                                    // clearing (a new game's) would read as slowness
const SF_SAMPLE_MIN_NODES = 15000;  // and ones this small are mostly overhead too
const SF_STRETCH_MAX = 10;
const sfSpeed = { benchNps: null, benchMs: null, benchNodes: 0, samples: [] };
let _sfBench = null;
let _sfGoAt = 0, _sfGoNodes = 0;    // the running search: when it was sent, positions so far
let _sfAfterNewGame = false;        // set by botStart's ucinewgame: skip the next reading

function _sfBenchStart(done) {
  const b = _sfBench = { done: done, run: 0, t0: 0, nodes: 0, best: null, stopped: false, timer: null };
  sfWorker.postMessage('setoption name Skill Level value 20');
  sfCurrentSkillLevel = 20;
  // The whole measurement has SF_BENCH_MAX_MS. The search running then is
  // stopped and what it got through is the reading; an engine that does not
  // answer the stop within SF_BENCH_GRACE_MS is handed over unmeasured (an
  // engine that answers "ready" but never searches: its searches then meet
  // their own limits, as they always did). Its bestmove, should it ever come,
  // is owed and discarded.
  b.timer = setTimeout(function () {
    if (_sfBench !== b) return;
    b.stopped = true;
    try { sfWorker.postMessage('stop'); } catch (e) {}
    b.timer = setTimeout(function () {
      if (_sfBench !== b) return;
      if (b.t0) sfBestmovesOwed++;
      _sfBenchFinish(b, b.best || (b.t0 && b.nodes ? { ms: performance.now() - b.t0, nodes: b.nodes } : null));
    }, SF_BENCH_GRACE_MS);
  }, SF_BENCH_MAX_MS);
  _sfBenchRun();
}
// Each run starts on an empty hash, and is timed from the engine's word that
// it has emptied it (clearing 16 MB is no part of the search).
function _sfBenchRun() {
  const b = _sfBench;
  b.run++; b.nodes = 0; b.t0 = 0;
  sfWorker.postMessage('ucinewgame');
  sfWorker.postMessage('isready');
}
function _sfBenchLine(line) {
  const b = _sfBench;
  if (line === 'readyok') {
    if (b.t0) return;
    if (b.stopped) { _sfBenchFinish(b, b.best); return; }
    b.t0 = performance.now();
    sfWorker.postMessage('position fen ' + SF_BENCH_FEN);
    sfWorker.postMessage('go depth ' + SF_BENCH_DEPTH);
    return;
  }
  if (line.startsWith('info')) { const m = / nodes (\d+)/.exec(line); if (m) b.nodes = +m[1]; return; }
  if (!line.startsWith('bestmove')) return;
  const ms = performance.now() - b.t0;
  const r = { ms, nodes: b.nodes };
  // Runs 2 and 3 are timed and the faster kept (the second could still be
  // half-optimised: 21-27 ms on the desktop where the third settled at ~20).
  // The first is the reading only when there is no other: a run so long that
  // another is not worth the wait, or the measurement's time ran out.
  const nps = x => x && x.nodes > 0 && x.ms > 0 ? x.nodes / x.ms : 0;
  if (b.run > 1 && nps(r) > nps(b.best)) b.best = r;
  if (!b.stopped && b.run < 3 && ms < SF_BENCH_MAX_MS / 3) { _sfBenchRun(); return; }
  _sfBenchFinish(b, b.best || r);
}
function _sfBenchFinish(b, r) {
  clearTimeout(b.timer);
  _sfBench = null;
  if (r && r.nodes > 0 && r.ms > 0) {
    sfSpeed.benchMs = r.ms;
    sfSpeed.benchNodes = r.nodes;
    sfSpeed.benchNps = r.nodes / r.ms * 1000;
    _sfSpeedPush(sfSpeed.benchNps);
  }
  // No ucinewgame after it: each game sends its own (botStart), and one here
  // would be timed as part of the first real search.
  console.log('[engine] ' + sfSpeedText());
  b.done();
}
// Every search on the bot's engine starts here, so it can be timed.
function _sfGo(cmd) {
  _sfGoAt = _sfAfterNewGame ? 0 : performance.now();
  _sfAfterNewGame = false;
  _sfGoNodes = 0;
  sfWorker.postMessage(cmd);
}
function _sfNoteNodes(line) {
  const m = / nodes (\d+)/.exec(line);
  if (m) _sfGoNodes = +m[1];
}
function _sfSpeedPush(nps) {
  sfSpeed.samples.push(nps);
  if (sfSpeed.samples.length > SF_SPEED_SAMPLES) sfSpeed.samples.shift();
}
// The running search ended (its bestmove came, or a limit stopped it): one
// reading, if it ran long enough to say anything.
function _sfSpeedSampleRunning() {
  if (!_sfGoAt) return;
  const ms = performance.now() - _sfGoAt;
  _sfGoAt = 0;
  if (_sfGoNodes >= SF_SAMPLE_MIN_NODES && ms >= SF_SAMPLE_MIN_MS) _sfSpeedPush(_sfGoNodes / ms * 1000);
}
// Positions a second, as planned on; null before the first reading.
function sfDeviceNps() {
  const xs = sfSpeed.samples.slice().sort(function (a, b) { return a - b; });
  return xs.length ? xs[Math.floor((xs.length - 1) * SF_SPEED_QUANTILE)] : null;
}
// How many times slower than the reference desktop (below 1: faster).
function sfSlowdown() {
  const v = sfDeviceNps();
  return v ? SF_REF_NPS / v : 1;
}
// What the time limits are multiplied by: 1 at the desktop's speed, then half
// as much again as the slowdown (2× slower → 2.5×, 4× → 5.5×), at most 10×.
function sfTimeStretch() {
  return Math.max(1, Math.min(SF_STRETCH_MAX, 1.5 * sfSlowdown() - 0.5));
}
// A time limit of `baseMs` on the desktop, on this device. In a timed bot game a
// stretched limit stops at the flag ceiling, a tenth of the clock plus the
// increment (botFlagCeilingMs, without its jitter), but never below the
// desktop's own limit: on a desktop nothing changes.
function sfLimitMs(baseMs) {
  const s = sfTimeStretch();
  if (!(s > 1)) return baseMs;
  let ms = baseMs * s;
  const cap = _sfClockCapMs();
  if (cap != null) ms = Math.max(baseMs, Math.min(ms, cap));
  return Math.round(ms);
}
function _sfClockCapMs() {
  try {
    if (typeof botActive === 'undefined' || !botActive || typeof botClockMs !== 'function') return null;
    const c = botClockMs();
    if (c == null) return null;
    const inc = (typeof clockInc === 'number') ? clockInc : 0;
    return c / 10 + inc * 1000;
  } catch (e) { return null; }
}

// ── What a check of n moves costs ────────────────────────────────────────────
// The personality's checks (sfEvalMoves) score n candidate moves in one search.
// Positions searched at depth 10 (the Budget checks), by n: the 75th percentile
// over 249 positions from 16 Maia 1500 self-play games, Maia's top n moves in
// each, a fresh hash every time (Nov 2026). A slow end of the spread, so most
// checks come in under the estimate. The median is about half of it:
//
//   n            2     4     8    12    16    24    32
//   median     6.6k   15k   32k   55k   79k  129k  189k
//   75th pct    21k   46k   82k  120k  158k  213k  306k
//
// On the reference desktop that is 1.0 M positions a second throughout (the
// 25th percentile of each n's speeds 0.96-1.02 M), with no fixed overhead
// worth counting: a 16-move check ~150 ms, 32 moves ~300 ms. Each ply either
// side of 10 doubles or halves it (depth 8 over every legal move, ~32: 77k
// at the 75th percentile against 306k / 4).
const SF_PROBE_NODES = [[2, 21000], [4, 46000], [8, 82000], [12, 120000],
                        [16, 158000], [24, 213000], [32, 306000]];
// How the same check scales with the pieces on the board, against the table
// (75th percentiles by band over the same positions, n = 4, 8 and 16 alike):
//   pieces    ≤12    13-18   19-24   25-28   29-32
//   × table   0.35   0.35    0.9     1.1     1.85
// An opening position costs nearly twice a middlegame's, an ending a third.
const SF_PROBE_PIECES = [[16, 0.35], [21.5, 0.9], [26.5, 1.1], [30.5, 1.85]];
const SF_PROBE_OVERHEAD_MS = 2;
function _sfPieceFactor(fen) {
  if (!fen) return 1;
  const k = String(fen).split(' ')[0].replace(/[^a-zA-Z]/g, '').length, t = SF_PROBE_PIECES;
  if (k <= t[0][0]) return t[0][1];
  for (let i = 1; i < t.length; i++) {
    if (k <= t[i][0]) return t[i - 1][1] + (t[i][1] - t[i - 1][1]) * (k - t[i - 1][0]) / (t[i][0] - t[i - 1][0]);
  }
  return t[t.length - 1][1];
}
// `fen` (optional) scales it by the pieces on the board.
function sfProbeNodes(n, depth, fen) {
  const t = SF_PROBE_NODES, scale = Math.pow(2, (depth || 10) - 10) * _sfPieceFactor(fen);
  if (n <= t[0][0]) return t[0][1] * scale;
  for (let i = 1; i < t.length; i++) {
    if (n <= t[i][0]) {
      const [n0, v0] = t[i - 1], [n1, v1] = t[i];
      return (v0 + (v1 - v0) * (n - n0) / (n1 - n0)) * scale;
    }
  }
  const [na, va] = t[t.length - 2], [nb, vb] = t[t.length - 1];
  return (vb + (vb - va) * (n - nb) / (nb - na)) * scale;
}
// Milliseconds a check of n moves at `depth` should take here, in the position
// `fen` if given (else a middlegame's); null before the engine is measured.
function sfExpectedProbeMs(n, depth, fen) {
  const v = sfDeviceNps();
  if (!v || !(n >= 2)) return null;
  return sfProbeNodes(n, depth || 10, fen) / v * 1000 + SF_PROBE_OVERHEAD_MS;
}
// The limit a check of n moves runs under: the desktop's (2 s plus 0.15 s a
// move, at most 7 s), stretched for this device.
function sfProbeBaseLimitMs(n) {
  return Math.min(REGAN_PROBE_TIMEOUT_MAX_MS, 2000 + n * 150);
}

// ── Moves checked per turn (this device) ─────────────────────────────────────
// The most moves one personality check may score, set in the builder for this
// device only (a bot file carries no part of it): 0 = all of them. The
// recommendation is the most this device checks inside the desktop's own limit
// for that many (sfRecommendedCheckCap); a desktop is recommended all of them.
const SF_CHECK_CAP_KEY = 'bm_checkCap';
const SF_CHECK_CAP_CHOICES = [2, 3, 4, 6, 8, 12, 16, 24];
function sfCheckCap() {
  try {
    const v = parseInt(localStorage.getItem(SF_CHECK_CAP_KEY), 10);
    return v >= 2 ? v : 0;
  } catch (e) { return 0; }
}
function sfSetCheckCap(n) {
  try {
    if (n >= 2) localStorage.setItem(SF_CHECK_CAP_KEY, String(n | 0));
    else localStorage.removeItem(SF_CHECK_CAP_KEY);
  } catch (e) {}
}
// The candidates a check is allowed: `list` cut to the device's cap. The first
// entries are the ones that matter (the popular move, the pick), so they stay.
function sfCapCandidates(list) {
  const cap = sfCheckCap();
  return cap && list.length > cap ? list.slice(0, cap) : list;
}
// The most moves (a builder choice, or 0 = all) whose check this device is
// expected to finish inside the desktop's limit for it. null before it has been
// measured.
function sfRecommendedCheckCap() {
  if (!sfDeviceNps()) return null;
  // Expected × 1.5 for the spread between positions and readings.
  const fits = n => sfExpectedProbeMs(n, 10) * 1.5 <= sfProbeBaseLimitMs(n);
  if (fits(40)) return 0;
  let best = 2;
  for (const n of SF_CHECK_CAP_CHOICES) if (fits(n)) best = n;
  return best;
}
function _sfMs(ms) {
  return ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + ' s';
}
// "Engine speed 0.21 M positions/s, 4.8× slower than a desktop: time limits ×6.7"
// (below 0.1 M in thousands: "45k positions/s")
function sfSpeedText() {
  const v = sfDeviceNps();
  if (!v) return 'Engine speed not measured yet';
  const f = sfSlowdown(), s = sfTimeStretch();
  return 'Engine speed ' + (v >= 1e5 ? (v / 1e6).toFixed(2) + ' M' : Math.round(v / 1000) + 'k') + ' positions/s' +
    (f >= 1.15 ? ', ' + f.toFixed(1) + '× slower than a desktop' : f <= 0.87 ? ', ' + (1 / f).toFixed(1) + '× a desktop' : ', about a desktop\'s') +
    (f >= 1.15 ? ': time limits ×' + s.toFixed(1) : '');
}
// What the builder and the Lichess log show: the speed, what checks cost here,
// the recommendation and the setting.
function sfSpeedReport() {
  const v = sfDeviceNps();
  const cap = sfCheckCap(), rec = sfRecommendedCheckCap();
  return {
    measured: !!v,
    text: sfSpeedText(),
    slowdown: sfSlowdown(),
    stretch: sfTimeStretch(),
    expected: v ? [4, 8, 16, 32].map(n => ({ n, ms: sfExpectedProbeMs(n, 10) })) : [],
    cap, recommended: rec,
    choices: SF_CHECK_CAP_CHOICES.slice(),
    last: sfLastCheck,
  };
}

// "Engine speed 0.21 M positions/s, 4.8× slower than a desktop: time limits
// ×6.7. Checking 4 / 8 / 16 / 32 moves ≈ 0.3 / 0.6 / 1.1 / 2.2 s here. Moves
// checked a turn: all (recommended: at most 8, in the builder's Personality)."
function sfSpeedLogLine() {
  const r = sfSpeedReport();
  if (!r.measured) return r.text;
  const secs = r.expected.map(e => e.ms < 95 ? (e.ms / 1000).toFixed(2) : (e.ms / 1000).toFixed(1));
  const capTxt = c => c ? 'at most ' + c : 'all';
  return r.text + '. Checking ' + r.expected.map(e => e.n).join(' / ') + ' moves ≈ ' +
    secs.join(' / ') + ' s here. Moves checked a turn: ' + capTxt(r.cap) +
    (r.recommended == null || r.recommended === r.cap ? ''
      : ' (recommended: ' + capTxt(r.recommended) + ", in the builder's Personality)");
}

// The checks the bot's current turn ran (sfEvalMoves), for its log line:
// reset as each turn starts (botMakeMove).
let sfTurnChecks = [];
let sfLastCheck = null;
// "checked 12 moves in 2.3 s (expected 2.1 s)", one count per check ("10 + 12
// moves"), or '' when nothing was checked.
function sfTurnChecksText() {
  if (!sfTurnChecks.length) return '';
  let ms = 0, exp = 0, haveExp = true, cut = null;
  const ns = [];
  for (const c of sfTurnChecks) {
    ns.push(c.n); ms += c.ms;
    if (c.expectedMs == null) haveExp = false; else exp += c.expectedMs;
    if (c.cut) cut = c.limitMs;
  }
  return 'checked ' + ns.join(' + ') + ' moves in ' + _sfMs(ms) +
    (haveExp ? ' (expected ' + _sfMs(exp) + ')' : '') +
    (cut != null ? ', stopped at its ' + _sfMs(cut) + ' limit' : '');
}

// ── Ghost-only Stockfish worker (completely separate — never shared with bot) ─
var _sfGhostInitPromise = null;
function sfGhostInit() {
  // Return the SAME pending promise while init is in flight — returning a
  // resolved promise just because the worker object exists made every hover
  // during the multi-second wasm load see sfGhostReady=false and draw nothing.
  if (_sfGhostInitPromise) return _sfGhostInitPromise;
  _sfGhostInitPromise = new Promise(function(resolve, reject) {
    try {
      sfGhostWorker = new Worker(SF_LOCAL);
      sfGhostWorker.onmessage = function(e) {
        var line = e.data;
        if (line === 'uciok')   sfGhostWorker.postMessage('isready');
        if (line === 'readyok') { sfGhostReady = true; resolve(); }
        if (line.startsWith('bestmove')) {
          // Discard bestmoves from abandoned searches (see sfBestmovesOwed)
          if (sfGhostBestmovesOwed > 0) { sfGhostBestmovesOwed--; return; }
          if (sfGhostPending) {
            var parts = line.split(' ');
            var move  = parts[1];
            var res   = sfGhostPending;
            sfGhostPending = null;
            res(move && move !== '(none)' ? move : null);
          }
        }
      };
      sfGhostWorker.onerror = function(e) { console.warn('Ghost SF error:', e); reject(e); };
      sfGhostWorker.postMessage('uci');
      setTimeout(function() { if (!sfGhostReady) reject(new Error('Ghost SF timeout')); }, 15000);
    } catch(e) { reject(e); }
  });
  // On failure, allow a future call to retry from scratch
  _sfGhostInitPromise.catch(function() {
    _sfGhostInitPromise = null;
    if (sfGhostWorker) { try { sfGhostWorker.terminate(); } catch(e) {} }
    sfGhostWorker = null; sfGhostReady = false;
  });
  return _sfGhostInitPromise;
}

// Convert from/to square indices to UCI move string (e.g. "e2e4")
function sqToUci(from, to, promo) {
  var files = 'abcdefgh';
  var fromStr = files[from % 8] + (8 - Math.floor(from / 8));
  var toStr   = files[to   % 8] + (8 - Math.floor(to   / 8));
  return fromStr + toStr + (promo || '');
}

function sfGhostGetMove(fen, depth, excludeUci, hypBoard, hypTurn, hypEp, hypCast) {
  return new Promise((resolve) => {
    if (!sfGhostWorker || !sfGhostReady) { resolve(null); return; }
    // Cancel any pending ghost search — its bestmove is still coming; discard it
    if (sfGhostPending) { sfGhostPending(null); sfGhostPending = null; sfGhostBestmovesOwed++; }
    sfGhostWorker.postMessage('stop');
    sfGhostPending = resolve;
    sf960Sync(sfGhostWorker);
    sfGhostWorker.postMessage('position fen ' + fen);

    var goCmd = 'go depth ' + Math.max(4, Math.min(12, depth));

    // If excluding a move, build searchmoves list of all legal moves EXCEPT excludeUci
    if (excludeUci && hypBoard && hypTurn != null) {
      var allUcis = [];
      for (var sq = 0; sq < 64; sq++) {
        var p = hypBoard[sq];
        if (!p || p.color !== hypTurn) continue;
        var moves = legalMovesFor(sq, hypBoard, hypEp != null ? hypEp : -1, hypCast || {wK:false,wQ:false,bK:false,bQ:false});
        for (var mi = 0; mi < moves.length; mi++) {
          var uci = sqToUci(sq, moves[mi]);
          // Handle pawn promotion
          var toR = Math.floor(moves[mi] / 8);
          if (p.piece === 'P' && (toR === 0 || toR === 7)) {
            // Add all four promotion options but only keep non-excluded
            ['q','r','b','n'].forEach(function(pr) {
              var u = sqToUci(sq, moves[mi], pr);
              if (u !== excludeUci) allUcis.push(u);
            });
            continue;
          }
          if (uci !== excludeUci) allUcis.push(uci);
        }
      }
      if (allUcis.length > 0) {
        goCmd = 'go depth ' + Math.max(4, Math.min(12, depth)) + ' searchmoves ' + allUcis.join(' ');
      }
    }

    sfGhostWorker.postMessage(goCmd);
    // Timeout scaled to the work actually requested. A flat 5 s silently broke
    // "SF Deep (depth 12)": on a phone that search — especially the second one,
    // which passes searchmoves over every legal move but one — routinely runs
    // past 5 s, the timeout resolved null, and no ghost was ever drawn. The
    // setting looked like it did nothing.
    var _budgetMs = Math.max(5000, Math.min(20000, depth * 1200)) * (excludeUci ? 1.6 : 1);
    setTimeout(() => {
      if (sfGhostPending === resolve) {
        sfGhostPending = null;
        sfGhostBestmovesOwed++; // engine still owes this search's bestmove
        resolve(null);
      }
    }, _budgetMs);
  });
}

// True when the latest sfGetMove ran out its whole time without the engine
// reporting even a one-ply best line: it is not answering, so the bot's last
// resort does not wait on it again (see _botLastResortMove).
let sfLastSearchSilent = false;

// ── The game's moves, for Stockfish ──────────────────────────────────────────
// Stockfish used to be given only the position (`position fen`), so it could
// not know a move repeats one played earlier in the game. A move that let the
// game be drawn by threefold repetition read as +8 rather than 0.00, and a
// winning bot shuffled straight into one: a tester's Flounder bot drew a +8
// game on Lichess that way (Nov 2026).
//
// When the position asked about is the live game's, it now goes as the game's
// start plus every move played, the way Stockfish is normally driven, and the
// third repetition scores as the draw it is. Measured on the tester's games
// (middlegame, a 191-ply rook ending, the +8 position): no slower — 114/105,
// 39/39, 19/13 ms, position-only vs with the moves — and in the +8 position
// exactly one move dropped to 0.00: the one that drew the game.
//
// Any other position — a premove's guess at the reply, a puzzle, the ghost's
// hypothetical — has no history and still goes as a bare FEN. So does the live
// one if the recorded moves fail to replay onto it exactly: a wrong history is
// worse than none.
const _SF_START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
let _sfHistKey = null, _sfHistFen4 = null;   // last replay: start|moves -> where it lands
function _sfFen4(fen) { return String(fen).split(' ').slice(0, 4).join(' '); }
// Where `moves` (UCI) lead from `start`, as FEN fields 1-4, or null. Pure: it
// does not touch the live board (parseFen would).
function _sfReplayFen4(start, moves) {
  const parts = String(start).split(' ');
  const rows = (parts[0] || '').split('/');
  if (rows.length !== 8) return null;
  let bd = {};
  for (let r = 0; r < 8; r++) {
    let c = 0;
    for (const ch of rows[r]) {
      if ('12345678'.includes(ch)) c += +ch;
      else { bd[r * 8 + c] = { piece: ch.toUpperCase(), color: ch === ch.toUpperCase() ? 'w' : 'b' }; c++; }
    }
  }
  let tn = parts[1] === 'b' ? 'b' : 'w';
  let cst = parseCastlingField(parts[2] || '-', bd).cst;
  let ep = (parts[3] && parts[3] !== '-') ? fileRankToSq(parts[3]) : -1;
  for (const u of moves) {
    const mv = uciToSq(u);
    const p = mv && bd[mv.from];
    if (!p || p.color !== tn) return null;
    const ne = computeEP(mv.from, mv.to, bd);
    cst = updateCastling(mv.from, mv.to, p, cst);
    bd = applyMove(mv.from, mv.to, bd, ep, mv.promo || 'Q');
    ep = ne;
    tn = tn === 'w' ? 'b' : 'w';
  }
  return _sfFen4(boardToFen(bd, tn, cst, ep));
}
// Stockfish plays Chess960 only with UCI_Chess960 on, and then reads and writes
// castling as king takes rook, which is how this board plays it in a Chess960
// game (20-chess-core). Each worker is told before every position it is sent,
// and only when the game's variant differs from what it was last told, so a
// standard game after a Chess960 one turns it back off.
function sf960Sync(w) {
  if (!w) return;
  const want = (typeof chess960 !== 'undefined') && !!chess960;
  if (w._bm960 === want) return;
  w.postMessage('setoption name UCI_Chess960 value ' + (want ? 'true' : 'false'));
  w._bm960 = want;
}

// The UCI `position` command for `fen`: with the game's moves when it is the
// live game's position, a bare FEN otherwise.
function sfPositionCmd(fen) {
  try {
    const hist = (typeof botMoveHistory !== 'undefined' && Array.isArray(botMoveHistory)) ? botMoveHistory : null;
    if (hist && hist.length) {
      const start = (typeof _gameStartFen !== 'undefined' && _gameStartFen) || _SF_START_FEN;
      const moves = hist.join(' ');
      const key = start + '|' + moves;
      if (key !== _sfHistKey) { _sfHistKey = key; _sfHistFen4 = _sfReplayFen4(start, hist); }
      if (_sfHistFen4 && _sfHistFen4 === _sfFen4(fen)) return 'position fen ' + start + ' moves ' + moves;
    }
  } catch (e) {}
  return 'position fen ' + fen;
}

// opts.timeoutMs: the safety timeout (default 5 s on a desktop, stretched on a
//   slower device: sfLimitMs).
// opts.fullStrength: with isDepth, search at Skill Level 20 rather than
//   whatever level the last request left set.
function sfGetMove(fen, levelOrDepth, isDepth=false, opts) {
  return new Promise((resolve) => {
    if (!sfWorker || !sfReady) { resolve(null); return; }
    sfLastSearchSilent = false;
    // Cancel any pending request — its search is still running, so the engine
    // still owes us a bestmove for it; mark it for discard.
    if (sfPendingResolve) {
      const old = sfPendingResolve;
      sfPendingResolve = null;
      sfBestmovesOwed++;
      old(null);
    }
    sfPendingResolve = resolve;
    sfWorker.postMessage('stop'); // cancel any in-progress search
    // ucinewgame is sent once per game in botStart — not here, as clearing the TT
    // every move would throw away the positional knowledge SF just built up.
    // Only update Skill Level when it actually changes.
    const wantLevel = !isDepth ? Math.max(0, Math.min(20, levelOrDepth))
                    : (opts && opts.fullStrength) ? 20 : null;
    if (wantLevel !== null && wantLevel !== sfCurrentSkillLevel) {
      sfWorker.postMessage('setoption name Skill Level value ' + wantLevel);
      sfCurrentSkillLevel = wantLevel;
    }
    sf960Sync(sfWorker);
    sfWorker.postMessage(sfPositionCmd(fen));
    // Levels at or below 0 run Skill 0 (the clamp above floors there) and are
    // separated by depth alone: 0 -> 4 ply, -1 -> 3, -2 -> 2, -3 -> 1.
    const depth = isDepth ? levelOrDepth
                : levelOrDepth <= 0  ? Math.max(1, 4 + levelOrDepth)
                : levelOrDepth <= 4  ? 5
                : levelOrDepth <= 10 ? 8
                :                      12;
    sfMovePv = null;
    _sfGo('go depth ' + depth);
    // Safety timeout after 5 s. It used to resolve null, which on a slow
    // device left the bot with no move at all. The search has been reporting
    // its best line as it went, so it is stopped (freeing the engine for the
    // next request) and that line is played. Null only if it never got one.
    setTimeout(() => {
      if (sfPendingResolve === resolve) {
        _sfSpeedSampleRunning();
        sfPendingResolve = null;
        sfBestmovesOwed++; // the engine will still emit a bestmove — discard it
        const pv = sfMovePv;
        sfMovePv = null;
        try { sfWorker.postMessage('stop'); } catch (e) {}
        if (!pv) sfLastSearchSilent = true;
        console.warn('[engine] move search timed out' + (pv ? ' — playing its best line so far' : ' with no move'));
        resolve(pv || null);
      }
    }, (opts && opts.timeoutMs > 0) ? opts.timeoutMs : sfLimitMs(5000));
  });
}

// ── MultiPV complexity probe ──────────────────────────────────────────────────
// Runs a depth-12 MultiPV=2 search on sfWorker concurrently with Maia inference.
// Returns Promise<{cplx:0..1, eval:cp}|null>. One-move cache on sfCplxFen.
function sfGetComplexity(fen) {
  return new Promise((resolve) => {
    if (!sfWorker || !sfReady) { resolve(null); return; }
    // Return cached result if position hasn't changed
    if (sfCplxFen === fen && sfCplxScore !== null) {
      resolve({ cplx: sfCplxScore, eval: sfCplxEval }); return;
    }
    // Cannot run while a move request is in flight — skip and return null
    if (sfPendingResolve) { resolve(null); return; }
    // Nor over another probe. Taking it over used to orphan that probe's
    // promise (its timeout no longer matched, so it never resolved) and parse
    // this result in the other probe's mode, which came back empty.
    if (sfCplxActive) { resolve(null); return; }
    sfCplxActive   = true;
    sfCplxPending  = resolve;
    sfCplxInfoLines = [];
    sfCplxFen      = fen;
    sfWorker.postMessage('stop');
    if (sfCurrentSkillLevel !== 20) {
      sfWorker.postMessage('setoption name Skill Level value 20');
      sfCurrentSkillLevel = 20;
    }
    sfWorker.postMessage('setoption name MultiPV value 2');
    sf960Sync(sfWorker);
    sfWorker.postMessage(sfPositionCmd(fen));
    _sfGo('go depth 12');
    // 3 s safety timeout (on a desktop; sfLimitMs) — avoids an indefinite wait
    // if SF is stalled
    setTimeout(() => {
      if (sfCplxPending === resolve) {
        _sfSpeedSampleRunning();
        sfCplxActive  = false;
        sfCplxPending = null;
        sfBestmovesOwed++; // probe's bestmove will still arrive — discard it
        sfWorker.postMessage('setoption name MultiPV value 1');
        sfCurrentSkillLevel = -1;
        resolve(null);
      }
    }, sfLimitMs(3000));
  });
}

// ── Two-move eval probe (degradation guard) ───────────────────────────────────
// Evaluates exactly the given candidate moves (searchmoves + MultiPV) and
// returns Promise<{uci: cp}|null>, scores from the side-to-move's perspective.
// Shares the probe plumbing with sfGetComplexity (sfCplxActive/sfCplxPending);
// only one probe runs at a time, and probes never run while a move request is
// in flight.
var sfProbeMode = 'cplx'; // 'cplx' | 'evalmoves' — how to parse the probe result

// {uci: volatility} from the most recent evalmoves probe. Reset per bot move by
// botMakeMove so a stale position's numbers can never be scored against a new one.
var sfMoveComplexity = null;
// opts.timeoutMs: a tighter deadline than the default (never looser).
// opts.partialOk: on timeout, resolve with the deepest depth the search had
//   finished for EVERY candidate (see _parseEvalMovesPartial) rather than null.
//   Only Flounder asks for this: the guards that also call here fail open on
//   null by design, and a shallower verdict would change what they allow.
// sfLastProbeDepth is the depth the last partial result came from (null when
// the probe finished normally).
let sfLastProbeDepth = null;
function sfEvalMoves(fen, moves, depth, opts) {
  return new Promise((resolve) => {
    sfLastProbeDepth = null;
    if (!sfWorker || !sfReady || !moves || moves.length < 2) { resolve(null); return; }
    if (sfPendingResolve || sfCplxActive) { resolve(null); return; }
    // Safety timeout — the guard must not stall the bot's move. Scales with
    // candidate count since a wider MultiPV probe (CP-budget acceptance can
    // send well over a dozen moves) genuinely takes longer than the 2-move
    // degradation-guard probe; capped so a large list still fails open promptly.
    // Stretched on a slower device (sfLimitMs); a caller's deadline still wins.
    let timeoutMs = sfLimitMs(sfProbeBaseLimitMs(moves.length));
    if (opts && opts.timeoutMs > 0) timeoutMs = Math.min(timeoutMs, opts.timeoutMs);
    // Each check is noted for the turn's log line (sfTurnChecksText): how many
    // moves, how long it took against what this device was expected to take.
    const t0 = performance.now(), d = depth || 10;
    const expectedMs = sfExpectedProbeMs(moves.length, d, fen);
    const note = (cut) => {
      sfLastCheck = { n: moves.length, depth: d, ms: performance.now() - t0, expectedMs, limitMs: timeoutMs, cut };
      sfTurnChecks.push(sfLastCheck);
    };
    const done = (r) => { note(false); resolve(r); };
    sfCplxActive    = true;
    sfProbeMode     = 'evalmoves';
    sfCplxPending   = done;
    sfCplxInfoLines = [];
    sfCplxFen       = null; // never serve this probe's residue as a cached complexity result
    sfWorker.postMessage('stop');
    if (sfCurrentSkillLevel !== 20) {
      sfWorker.postMessage('setoption name Skill Level value 20');
      sfCurrentSkillLevel = 20;
    }
    sfWorker.postMessage('setoption name MultiPV value ' + moves.length);
    sf960Sync(sfWorker);
    sfWorker.postMessage(sfPositionCmd(fen));
    _sfGo('go depth ' + d + ' searchmoves ' + moves.join(' '));
    setTimeout(() => {
      if (sfCplxPending === done) {
        _sfSpeedSampleRunning();
        note(true);
        sfCplxActive  = false;
        sfProbeMode   = 'cplx';
        sfCplxPending = null;
        sfBestmovesOwed++; // probe's bestmove will still arrive — discard it
        // Stop it now: a probe left running holds the single engine thread,
        // and the next search on a slow device would queue behind it.
        sfWorker.postMessage('stop');
        sfWorker.postMessage('setoption name MultiPV value 1');
        sfCurrentSkillLevel = -1;
        const partial = (opts && opts.partialOk) ? _parseEvalMovesPartial(sfCplxInfoLines, moves) : null;
        if (partial) {
          sfLastProbeDepth = partial.depth;
          console.warn('[engine] eval probe timed out at ' + timeoutMs + ' ms — using depth ' + partial.depth);
          resolve(partial.evals);
        } else {
          resolve(null);
        }
      }
    }, timeoutMs);
  });
}

// ══════════════════════════════════════════════════════════════════════════
// REGAN MOVE-CHOICE MODEL — turning Stockfish into a distribution engine
// ══════════════════════════════════════════════════════════════════════════
// Kenneth Regan & Guy Haworth, "Intrinsic Chess Ratings" (AAAI 2011), fitted
// against 6,000+ games at each Elo milepost at 13 ply / 50 PV. The same author
// whose rating-vs-time-control data seeds Curve A.
//
// Equation (1) of the paper. For each legal move i with evaluation shortfall
// delta_i from the best move:
//
//     y_i = exp( -(delta_i / s)^c )        p_i = y_i / sum(y_j)
//
//   s  sensitivity — discrimination between near-equal moves. SMALLER is
//      stronger (it raises delta/s, pushing inferior moves down).
//   c  consistency — the exponent, governing how reliably bad moves are
//      avoided.
//
// WHY THIS SHAPE AND NOT A BELL CURVE. The fitted c sits around 0.44-0.51, so
// the tail decays like e^-sqrt(d). A Gaussian is c = 2 (e^-d^2); a plain
// exponential is c = 1. At c ~ 1/2 the tail is enormously fatter than either —
// which is the formal statement of "humans occasionally play something awful".
// A Gaussian on centipawn loss would also be symmetric (loss cannot go below
// zero) and would miss the huge spike AT zero: even 1600s play the engine's
// top move ~43% of the time. All three properties fall out of this curve for
// free, which is why the model samples moves directly rather than sampling a
// target loss and hunting for a move that matches it.
//
// Depth of the wide MultiPV probe that scores every legal move. Shallow and
// wide beats deep and narrow here: the model needs a score for the BAD moves
// too (they are the ones a beatable bot plays), and their relative ordering is
// stable long before the top move's evaluation settles.
const REGAN_PROBE_DEPTH = 8;

// In an ending of this many pieces or fewer (kings included) the probe looks
// deeper. Depth 8 rarely sees a king-and-rook mate coming, so there was little
// to tell progress from shuffling; at 12 the mate is often in sight, and a
// position this small costs Stockfish next to nothing to search. On a slow
// device the probe still stops at the turn's think time and plays from the
// deepest depth it finished. The ladder is untouched: its games ended at ply
// 70, long before an ending this small.
const FLOUNDER_ENDGAME_PIECES = 6, FLOUNDER_ENDGAME_DEPTH = 12;
function flounderProbeDepth(fen) {
  const pieces = String(fen).split(' ')[0].replace(/[^a-zA-Z]/g, '').length;
  return pieces <= FLOUNDER_ENDGAME_PIECES ? FLOUNDER_ENDGAME_DEPTH : REGAN_PROBE_DEPTH;
}

// Ceiling on the shared eval probe. Raised from 4500 when the legal-move probe
// (30+ moves) started hitting it; measured below.
const REGAN_PROBE_TIMEOUT_MAX_MS = 7000;

// ── The Flounder ladder ───────────────────────────────────────────────────
// MEASURED, not derived. Nine points, 756 games, each one calibrated by playing
// against Maia at the SAME rating and searching s for a 50% score, bracketed
// +/-100 so the rating is pinned from both sides. Every point is +/-74 at 95%.
//
// Why measured and not fitted: s is violently steep (the whole 600-2400 range
// lives between 0.069 and 0.113) and the relationship is not log-linear. A
// straight-line fit through these points is ~100 Elo out in places.
//
//   elo    s          elo    s
//   732    0.1133     1696   0.0832
//   884    0.1065     1959   0.0782
//   1118   0.1001     2204   0.0735
//   1289   0.0941     2387   0.0691
//   1559   0.0885
//
// Adaptive subdivision found the curve SMOOTH — all four midpoint tests landed
// inside a 75 Elo tolerance on the first try, so no interval needed splitting.
// Outside 732-2387 the values are extrapolated and provisional.
//
// THIS TABLE IS SPECIFIC TO STOCKFISH 18 lite AT PROBE DEPTH 8. Any change of
// engine, network or depth invalidates it. scripts/fit-flounder-adaptive-refine
// is how it gets rebuilt.
//
// The 600 rung was added later and is worth its own note. It sits exactly on
// the slope the table already extrapolated, so it changes no behaviour — what
// changed is that it is now MEASURED rather than assumed, which is what lets
// the dial offer 600 at all. 40 games against Maia 600 under the shipped rule:
//
//   s = 0.1196  ->  54%  (implied 626)   <- this value, the extrapolation
//   s = 0.1320  ->  54%  (implied 626)
//   s = 0.1438  ->  36%  (implied 502)
//
// Two things worth carrying forward. The earlier nine-anchor run put 600 at
// s = 0.1438; under the shipped selection rule that is a 500, not a 600, so
// the old figure must not be reintroduced. And 0.1196 and 0.1320 measured
// identically, which is the badly-conditioned bottom end showing up again —
// down here a wide range of s buys the same strength, so precision in s is
// not worth chasing.
const FLOUNDER_LADDER = [
  [600, 0.1196],
  [732, 0.1133], [884, 0.1065], [1118, 0.1001], [1289, 0.0941], [1559, 0.0885],
  [1696, 0.0832], [1959, 0.0782], [2204, 0.0735], [2387, 0.0691],
];

// c is Regan's cfit column as a closed form — no games needed. It sets the tail
// weight, which is what makes low ratings play mostly-clean chess punctuated by
// real mistakes rather than bleeding mediocrity evenly.
//
// Below 1600 this is extrapolation past his data, and his data contains almost
// no blunders at all (FIDE 1600+, lopsided positions excluded), so the far tail
// is model rather than measurement. Maia's own error rates are the empirical
// check on it: 78cp expected loss at 600 falling to 17cp at 2600.
const flounderC = elo =>
  Math.max(0.28, Math.min(0.55, 0.436 + (elo - 1600) * 0.00007));

// Regan's perceptual scale, applied to the EVALUATION and then differenced —
// not to the difference. That ordering is what discounts errors made in an
// already-decided position, which is the winning/losing/equal conditioning.
const _flounderScale = v => Math.sign(v) * Math.log(1 + Math.abs(v) / 100);

// ...except in a WON position: the bot's best move is at least this good (cp),
// or it is at least FLOUNDER_DECIDED_LEAD ahead in material. There:
//   • moves are compared in plain centipawns (pawns, in d's units: near
//     equality ln(1 + x/100) is x/100, the yardstick the scale starts from);
//   • a mate one move slower costs a pawn (_flounderPlainCp), not a centipawn;
//   • no one move may cost more than FLOUNDER_DECIDED_MAX_LOSS.
//
// The perceptual scale discounts errors in a decided position, which is
// faithful to how humans are MEASURED and wrong for how they PLAY: at +15 it
// treated everything down to about +7 as the same move, and every mate as the
// same mate. Sampling fresh each move with nothing to tell progress from
// shuffling, a winning Flounder wandered until a repetition or the fifty-move
// rule drew it, and its heavy tail — "a rare move costs a piece" — now and
// then spent that piece on the rook that was the whole win. A tester's 1825
// bot did exactly that on Lichess (Nov 2026).
//
// Why material as well as the evaluation: Stockfish rates king and rook
// against king at only about +2.5 at the probe's depth, and shrinks every
// score as the fifty-move count climbs, so an evaluation threshold alone
// mostly never fired in the very endings it is for.
//
// Why the cap: it is the bound weakened Stockfish has. Its Skill Level picks
// among its top moves with a random push of at most about a pawn, so it can
// play slowly but never gives a won ending back. The bar is parity with the
// Stockfish level beside the rating — Flounder interpolates Stockfish, it does
// not have to out-convert it — and without the cap Flounder fell short of it.
//
// Measured (Nov 2026): 7 won endings x 4 tries against full-strength
// Stockfish (KR v K from four starts and the tester's game, KQ v K, the
// tester's rook-and-pawns ending), everyone given the game's moves (see
// sfPositionCmd), all at 1825:
//   Stockfish level 2, the level beside 1825      21/28 won, none lost
//   Flounder as it was (log scale throughout)      7/28 won, often gave the rook back
//   + won-position rules above                    18/28 won, 1 lost
//   + deeper probe in small endings (as shipped)   23/27 won, none lost
// Flounder's wins were also quicker with the deeper probe (mate in 9-39).
//
// Losing positions keep the scale: a bot that is lost shrugging off further
// losses is the human behaviour the scale is there for.
//
// The ladder should barely move: its games were cut at ply 70 and scored on
// material, so a lead this size already counted as the win this converts.
const FLOUNDER_DECIDED_CP = 500;
const FLOUNDER_DECIDED_LEAD = 5;        // material points (P 1, N/B 3, R 5, Q 9): a rook
const FLOUNDER_DECIDED_MAX_LOSS = 1.0;  // pawns, the most one move may cost when won
// Material ahead for the side to move, in points.
function _flounderMaterialLead(fen) {
  const val = { p: 1, n: 3, b: 3, r: 5, q: 9 };
  const parts = String(fen).split(' ');
  const me = parts[1] === 'b' ? 'b' : 'w';
  let lead = 0;
  for (const ch of parts[0] || '') {
    const v = val[ch.toLowerCase()];
    if (!v) continue;
    const white = ch !== ch.toLowerCase();
    lead += (white === (me === 'w')) ? v : -v;
  }
  return lead;
}
// The probe maps a mate to ±(10000 − moves to mate), so a mate one move slower
// reads as 1 cp worse — nothing, to the sampler, which then drifted from mate
// in 6 to mate in 10 and back without ever arriving. In a won position a move
// of mate distance is worth a pawn instead.
function _flounderPlainCp(v) {
  if (v >= 9000)  return 10000 - 100 * (10000 - v);
  if (v <= -9000) return -10000 + 100 * (10000 + v);
  return v;
}

// Interpolate ln(s) between measured points; extrapolate on the end slopes.
function flounderParams(elo) {
  const T = FLOUNDER_LADDER, e = elo || 1500;
  const c = flounderC(e);
  const ln = Math.log;
  if (e <= T[0][0]) {
    const m = (ln(T[1][1]) - ln(T[0][1])) / (T[1][0] - T[0][0]);
    return { s: Math.exp(ln(T[0][1]) + (e - T[0][0]) * m), c };
  }
  const last = T.length - 1;
  if (e >= T[last][0]) {
    const m = (ln(T[last][1]) - ln(T[last-1][1])) / (T[last][0] - T[last-1][0]);
    return { s: Math.exp(ln(T[last][1]) + (e - T[last][0]) * m), c };
  }
  for (let i = 0; i < last; i++) if (e >= T[i][0] && e <= T[i+1][0]) {
    const t = (e - T[i][0]) / (T[i+1][0] - T[i][0]);
    return { s: Math.exp(ln(T[i][1]) + t * (ln(T[i+1][1]) - ln(T[i][1]))), c };
  }
  return { s: T[last][1], c };
}

// ── Temperature, on an engine that has no distribution to flatten ────────────
// Maia's Temperature raises p^(1/T): the probabilities flatten, the bot picks
// less-popular moves more often, and it plays wilder and somewhat worse.
//
// Flounder samples a cost rather than a move, so there is nothing to flatten.
// The analogue is the Weibull SHAPE c. Below 1, lowering c simultaneously puts
// more mass at zero and fattens the tail: more moves that cost nothing at all,
// punctuated by rarer but larger disasters. Consistency falls, and the mean
// cost rises with it — which is the same trade Maia's temperature makes.
//
// THIS MOVES REAL STRENGTH, and the label on the control has to say so. The CP
// Budget band is rating-neutral by construction because it is symmetric; this
// is not. At the ends of the slider it is worth on the order of 100-150 Elo,
// and the ladder's own rungs are +/-74, so it is deliberately kept modest:
// c shifts by at most about 0.03 across the whole range.
//
// Symmetric in log-temperature, so T = 1 is exactly neutral and leaves the
// measured ladder untouched.
const FLOUNDER_TEMP_C_GAIN = 0.027;

// `temp` is the EFFECTIVE temperature for this move — base, then curve B's
// time-pressure escalation, then the complexity adjustment — exactly the value
// the Maia paths hand to pickFromProbs. It is passed in rather than fetched
// here, because reaching for botMaiaBaseTemp() got only the BASE: curve B and
// the complexity dial were both visible, both toggleable, and both inert on
// this engine. A control that does nothing is worse than one that is absent.
function flounderTempAdjustedC(c, temp) {
  let T = temp;
  if (!Number.isFinite(T)) {
    try { if (typeof botMaiaBaseTemp === 'function') T = botMaiaBaseTemp(); }
    catch (e) { T = 1; }
  }
  if (!(T > 0) || Math.abs(T - 1) < 1e-9) return c;
  return Math.max(0.28, Math.min(0.55, c - FLOUNDER_TEMP_C_GAIN * Math.log(T)));
}

// log-gamma (Lanczos), needed only for the mean of the target distribution.
function _lgamma(x){
  const g = 7, C = [0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - _lgamma(1 - x);
  x -= 1;
  let a = C[0];
  const t = x + g + 0.5;
  for (let i = 1; i < g + 2; i++) a += C[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

// Mean of Weibull(shape c, scale s) — the size of a typical turn's cost at this
// rating. It is the natural yardstick for "how far from the sampled target am I
// willing to drift for style", and unlike the CP Budget it does not grow when
// the personality allowance does. See flounderApplyPersonality for why that
// distinction turned out to matter.
function flounderTargetMean(s, c) {
  return s * Math.exp(_lgamma(1 + 1 / c));
}

// How far past the sampled target a move may sit and still be chosen.
//
// Without this the sampler takes whichever move is NEAREST the target in
// absolute distance, which in a forced position can mean answering "throw away
// about 40cp" by hanging a rook, because the rook was the closest thing on
// offer. Erring toward a better move is harmless; erring far toward a worse one
// reads as broken, and Stockfish never does it at any skill level.
//
// Measured: fires on ~0.1% of moves, and only about a third of those are in
// positions still live enough for it to matter, so the rating effect is bounded
// at +7 Elo at the bottom of the ladder and +2 at the top — a tenth of the
// measurement precision. Confirmed live over 20 bracketed games at 732.
const FLOUNDER_OVERSHOOT_MARGIN = 0.5;

// How likely this bot is to play each candidate: the share of the target-cost
// distribution that lands on each move under the same nearest-without-
// overshooting rule flounderChooseMove applies. Stratified quantiles rather
// than random draws, so it is deterministic and costs n × moves comparisons.
//
// It answers the question Maia's probabilities answer — how often would a
// player of this rating choose this move here — which is what the rest of the
// bot needs from an engine: move blink asks whether the bot is all but certain
// of its move, and stalemate-seeking reweights the moves the bot might play.
// Personality is not included; it is applied to the move, not to this.
const FLOUNDER_SEL_QUANTILES = 256;
// `tauCap`: the most one move may cost (a won position; see
// FLOUNDER_DECIDED_MAX_LOSS), so this matches what flounderChooseMove plays.
function flounderSelectionProbs(d, s, cEff, tauCap) {
  const n = FLOUNDER_SEL_QUANTILES;
  const counts = new Array(d.length).fill(0);
  const cap = tauCap > 0 ? tauCap : Infinity;
  for (let j = 0; j < n; j++) {
    const tau = Math.min(cap, s * Math.pow(-Math.log(1 - (j + 0.5) / n), 1 / cEff));
    let k = -1, gap = Infinity;
    for (let i = 0; i < d.length; i++) {
      if (d[i] > tau + FLOUNDER_OVERSHOOT_MARGIN) continue;
      const g = Math.abs(d[i] - tau);
      if (g < gap) { gap = g; k = i; }
    }
    if (k < 0) { let lo = Infinity; for (let i = 0; i < d.length; i++) if (d[i] < lo) { lo = d[i]; k = i; } }
    counts[k]++;
  }
  return counts.map(c => c / n);
}

// FEN → legal moves, WITHOUT touching game state.
//
// parseFen() assigns to the `turn`, `castling` and `epSq` globals as a side
// effect, so calling it mid-move would silently rewrite the live game.
function _fenLegalUcis(fen) {
  const parts = String(fen).split(' ');
  const bd = {};
  const rows = parts[0].split('/');
  for (let r = 0; r < 8; r++) {
    let c = 0;
    for (const ch of rows[r]) {
      if ('12345678'.includes(ch)) { c += +ch; }
      else { bd[r * 8 + c] = { piece: ch.toUpperCase(), color: ch === ch.toUpperCase() ? 'w' : 'b' }; c++; }
    }
  }
  const tn = parts[1] || 'w';
  const cs = parts[2] || '-';
  const cst = { wK: cs.includes('K'), wQ: cs.includes('Q'), bK: cs.includes('k'), bQ: cs.includes('q') };
  const ep = (parts[3] && parts[3] !== '-') ? fileRankToSq(parts[3]) : -1;
  const out = [];
  for (let sq = 0; sq < 64; sq++) {
    const p = bd[sq];
    if (!p || p.color !== tn) continue;
    for (const d of legalMovesFor(sq, bd, ep, cst)) {
      const promo = (p.piece === 'P' && (Math.floor(d / 8) === 0 || Math.floor(d / 8) === 7)) ? 'q' : '';
      out.push(sqName(sq) + sqName(d) + promo);
    }
  }
  return out;
}

// ── Flounder: pick a move for a bot of the given rating ───────────────────
//
// Sample how much this turn should COST, then play the move closest to that.
//
//   1. one MultiPV probe scores every legal move
//   2. each evaluation goes on the perceptual scale, then differences give the
//      shortfall of each move
//   3. draw a target from Weibull(shape c, scale s) — Regan's curve IS this
//      distribution's survival function, so this is his model expressed as a
//      continuous law over cost rather than a discrete law over moves
//   4. play the nearest move that does not overshoot the target
//
// Sampling a cost rather than a move is what makes the rating dial tractable:
// Regan's own normalisation over the move list adapts to the position, which is
// faithful but means the same s produces a different agent in every position.
// Measured, that version's ratings were worth ~120 real Elo per 400 labelled.
//
// Returns { uci, cp, tau, dist, evals } or null so the caller can fall back to a
// plain search. `dist` is flounderSelectionProbs keyed by move; `evals` is the
// probe's score for every legal move.
//
// `opts.staleSeek` lets stalemate-seeking take over when it is active. Only the
// bot's own turn passes it: the desperation scoring reads the LIVE board, so
// it must not run for a position that is not the one on the board.
// The shortest a Flounder probe is cut to by the turn's think time. A desktop
// finishes the depth-8 probe in well under a second, so this floor keeps the
// calibrated depth everywhere but on hardware that could not reach it anyway.
const FLOUNDER_PROBE_MIN_MS = 1500;

async function flounderChooseMove(fen, elo, depth, effTemp, opts) {
  try {
    if (!sfReady) { try { await sfInit(); } catch (e) { return null; } }
    const moves = _fenLegalUcis(fen);
    if (!moves.length) return null;
    if (moves.length === 1) return { uci: moves[0], cp: 0, tau: 0, dist: { [moves[0]]: 1 } };
    // opts.budgetMs is the turn's think time. On normal hardware the probe takes
    // a fraction of it and nothing changes; on a slow device it stops there and
    // plays from the deepest depth it finished, instead of spending up to 7 s
    // and then nothing. Never under FLOUNDER_PROBE_MIN_MS.
    // The floor stretches on a slower device (sfLimitMs), so it still reaches
    // the depth the ladder was measured at where it can.
    const budget = (opts && opts.budgetMs > 0)
      ? Math.max(sfLimitMs(FLOUNDER_PROBE_MIN_MS), opts.budgetMs) : 0;
    const evals = await sfEvalMoves(fen, moves, depth || flounderProbeDepth(fen),
                                    { timeoutMs: budget, partialOk: true });
    if (!evals) return null;
    const scored = moves.filter(m => evals[m] != null);
    if (scored.length < 2) return scored.length ? { uci: scored[0], cp: 0, tau: 0 } : null;

    let best = -Infinity;
    for (const m of scored) if (evals[m] > best) best = evals[m];
    // A won position (see FLOUNDER_DECIDED_CP): moves are compared in plain
    // centipawns, a mate a move slower costs a pawn, and no one move may cost
    // more than FLOUNDER_DECIDED_MAX_LOSS.
    const decided = best >= FLOUNDER_DECIDED_CP || _flounderMaterialLead(fen) >= FLOUNDER_DECIDED_LEAD;
    const gBest = _flounderScale(best), pBest = _flounderPlainCp(best);
    const d = scored.map(m => decided ? (pBest - _flounderPlainCp(evals[m])) / 100
                                      : gBest - _flounderScale(evals[m]));
    const tauCap = decided ? FLOUNDER_DECIDED_MAX_LOSS : Infinity;

    const { s, c } = flounderParams(elo);
    const cEff = flounderTempAdjustedC(c, effTemp);
    // Weibull inverse-CDF sample. The heavy tail at c < 1/2 is the point: most
    // turns cost almost nothing and a rare one costs a piece.
    const tau = Math.min(tauCap, s * Math.pow(-Math.log(1 - Math.random()), 1 / cEff));

    let k = -1, gap = Infinity;
    for (let i = 0; i < scored.length; i++) {
      if (d[i] > tau + FLOUNDER_OVERSHOOT_MARGIN) continue;
      const g = Math.abs(d[i] - tau);
      if (g < gap) { gap = g; k = i; }
    }
    // d = 0 always qualifies, so this is belt-and-braces.
    if (k < 0) { let lo = Infinity; for (let i = 0; i < d.length; i++) if (d[i] < lo) { lo = d[i]; k = i; } }

    const sel = flounderSelectionProbs(d, s, cEff, tauCap);
    const dist = {};
    for (let i = 0; i < scored.length; i++) if (sel[i] > 0) dist[scored[i]] = sel[i];

    // DESPERATION. When stalemate-seeking is active (lost, past its move
    // number), it chooses this move instead of the personality band — exactly
    // as it does on Maia, where it reweights the whole distribution rather than
    // a slice of it. The bot's own selection distribution plays the part of
    // Maia's, reweighted toward moves that lock its pieces or dump material,
    // then sampled.
    //
    // Before this, the only route to it was through the band, which is empty
    // at a CP Budget of 0 and capped by the overshoot rule otherwise — so on
    // Flounder the switch did nothing, or next to nothing.
    if (opts && opts.staleSeek && typeof _staleSeekActiveNow === 'function' &&
        _staleSeekActiveNow()) {
      const shaped = _maybeStaleSeek(dist);
      const pickUci = sampleFromProbs(shaped, 1);
      const ki = scored.indexOf(pickUci);
      if (ki >= 0) return { uci: scored[ki], cp: best - evals[scored[ki]], tau, dist, evals, decided, desperate: true };
    }

    // PERSONALITY. The rating has now decided how much this turn throws away;
    // personality decides which way. The hook lives in 50-bot-engine.js because
    // it needs the attractor machinery; when no personality is configured it
    // returns k unchanged, so this file's behaviour is untouched by default.
    // `decided` tells it d is in plain pawns, so the Budget band is too.
    let styled = false;
    // Confounder / Sharp read Maia after the moves nearest this turn's cost,
    // the band the personality chooses within (botMaiaChildProbe). The bot's
    // own turn only, as for the desperation scoring above: it is read against
    // the live board.
    if (opts && opts.staleSeek && typeof botUsesMaiaChild === 'function' && botUsesMaiaChild()) {
      const near = scored.map((m, i) => i)
        .sort((a, b) => Math.abs(d[a] - d[k]) - Math.abs(d[b] - d[k])).map(i => scored[i]);
      await botMaiaChildProbe(fen, near, elo);
    }
    if (typeof flounderApplyPersonality === 'function') {
      const alt = flounderApplyPersonality(scored, d, tau, k, FLOUNDER_OVERSHOOT_MARGIN,
        flounderTargetMean(s, cEff), decided);
      if (Number.isInteger(alt) && alt >= 0 && alt < scored.length) { styled = alt !== k; k = alt; }
    }
    return { uci: scored[k], cp: best - evals[scored[k]], tau, dist, evals, decided, styled };
  } catch (e) {
    return null;
  }
}

// The personality hook above is flounderApplyPersonality in 50-bot-engine.js.
// It takes the band of moves within +/- CP Budget of the selected move's cost
// and picks among them by closeness-to-target times attractor weight. With
// neutral attractors the closeness term is the only one, so the argmax is the
// nearest move to the target — bit for bit the rule the 756-game ladder was
// measured on. That equivalence is not a nicety: break it and the ladder stops
// describing the shipped bot.

// How hard is the position each candidate leads to?
//
// A MultiPV probe emits every candidate at EVERY depth it passes through — 304
// info lines for 38 moves at depth 8 — and _parseEvalMovesScores keeps only the
// deepest and drops the rest. Those discarded lines are a per-move difficulty
// measure sitting in plain view: a move whose evaluation keeps moving as the
// search looks deeper leads somewhere genuinely hard to assess, and one whose
// score is settled by depth 3 does not. It costs no engine time at all, because
// the search has already been paid for.
//
// Averaged per depth step rather than summed, so a probe that happened to
// report more iterations does not look more chaotic than one that reported
// fewer.
//
// HONEST LIMIT, measured: this reproduces at about 0.65 rank correlation
// between repeat probes of the same position. Shallow MultiPV does not allocate
// its nodes the same way twice. Four other formulations were tried — end to end,
// full range, deep plies only — and none beat it. Tension is the deterministic
// control; this one is the truer measure and the noisier one, which is why they
// are separate sliders rather than one blended number.
function _parseEvalMovesVolatility(lines) {
  var series = {};
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var dm  = line.match(/\bdepth (\d+)/);
    var pvm = line.match(/\bpv ([a-h][1-8][a-h][1-8][qrbn]?)/);
    var cm  = line.match(/\bscore cp (-?\d+)/);
    var mm  = line.match(/\bscore mate (-?\d+)/);
    if (!dm || !pvm) continue;
    var cp = cm ? +cm[1] : mm ? (+mm[1] > 0 ? 10000 - +mm[1] : -10000 - +mm[1]) : null;
    if (cp === null) continue;
    (series[pvm[1]] = series[pvm[1]] || []).push([+dm[1], cp]);
  }
  var out = {};
  for (var uci in series) {
    var a = series[uci].sort(function (x, y) { return x[0] - y[0]; });
    var sum = 0, n = 0;
    for (var j = 1; j < a.length; j++) { sum += Math.abs(a[j][1] - a[j - 1][1]); n++; }
    out[uci] = n ? sum / n : 0;
  }
  return Object.keys(out).length ? out : null;
}

// Parse MultiPV info lines into {uci: cp} using the deepest score seen for the
// first move of each pv. Mate scores map to ±(10000 − plies) so nearer mates
// compare higher.
function _parseEvalMovesScores(lines) {
  var best = {}; // uci → {depth, cp}
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var dm  = line.match(/\bdepth (\d+)/);
    var pvm = line.match(/\bpv ([a-h][1-8][a-h][1-8][qrbn]?)/);
    var cm  = line.match(/\bscore cp (-?\d+)/);
    var mm  = line.match(/\bscore mate (-?\d+)/);
    if (!dm || !pvm) continue;
    var cp = cm ? +cm[1] : mm ? (+mm[1] > 0 ? 10000 - +mm[1] : -10000 - +mm[1]) : null;
    if (cp === null) continue;
    var uci = pvm[1], d = +dm[1];
    if (!best[uci] || d >= best[uci].depth) best[uci] = { depth: d, cp: cp };
  }
  var out = {}, n = 0;
  for (var k in best) { out[k] = best[k].cp; n++; }
  return n ? out : null;
}

// What a probe that ran out of time had finished: the deepest depth at which
// every candidate has a score, so the moves are compared on equal terms. Mixing
// depths would not be: the moves searched deeper would read differently only
// because they had been searched further. Returns { depth, evals } or null.
function _parseEvalMovesPartial(lines, moves) {
  var want = new Set(moves);
  var byDepth = {};
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var dm  = line.match(/\bdepth (\d+)/);
    var pvm = line.match(/\bpv ([a-h][1-8][a-h][1-8][qrbn]?)/);
    var cm  = line.match(/\bscore cp (-?\d+)/);
    var mm  = line.match(/\bscore mate (-?\d+)/);
    if (!dm || !pvm || !want.has(pvm[1])) continue;
    var cp = cm ? +cm[1] : mm ? (+mm[1] > 0 ? 10000 - +mm[1] : -10000 - +mm[1]) : null;
    if (cp === null) continue;
    (byDepth[dm[1]] = byDepth[dm[1]] || {})[pvm[1]] = cp;   // a later line at a depth wins
  }
  var depths = Object.keys(byDepth).map(Number).sort(function (a, b) { return b - a; });
  for (var j = 0; j < depths.length; j++) {
    var ev = byDepth[depths[j]];
    if (Object.keys(ev).length >= want.size) return { depth: depths[j], evals: ev };
  }
  return null;
}

function _computeCplxScore(lines) {
  const byDepth = {};
  for (const line of lines) {
    const dm = line.match(/\bdepth (\d+)/);
    const pm = line.match(/\bmultipv (\d+)/);
    const cm = line.match(/\bscore cp (-?\d+)/);
    const mm = line.match(/\bscore mate (-?\d+)/);
    if (!dm || !pm) continue;
    const d = +dm[1], pv = +pm[1];
    const score = cm ? +cm[1] : mm ? (+mm[1] > 0 ? 3000 : -3000) : null;
    if (score === null) continue;
    if (!byDepth[d]) byDepth[d] = {};
    if (pv === 1) byDepth[d].pv1 = score;
    if (pv === 2) byDepth[d].pv2 = score;
  }
  const depths = Object.keys(byDepth).map(Number).filter(d => byDepth[d].pv1 != null);
  if (depths.length < 2) return { cplx: 0.5, eval: null };
  const pv1s   = depths.map(d => byDepth[d].pv1);
  const mean   = pv1s.reduce((a, b) => a + b, 0) / pv1s.length;
  const stdDev = Math.sqrt(pv1s.reduce((a, v) => a + (v - mean) ** 2, 0) / pv1s.length);
  const normStdDev = Math.min(1, stdDev / 100);
  const maxD   = Math.max(...depths);
  const gap    = byDepth[maxD].pv2 != null
    ? Math.abs(byDepth[maxD].pv1 - byDepth[maxD].pv2)
    : 200;
  const normGap = Math.max(0, 1 - Math.min(gap, 300) / 300);
  return { cplx: Math.min(1, normStdDev * 0.6 + normGap * 0.4), eval: byDepth[maxD].pv1 };
}

// Returns true if the complexity probe is worth running this move
function _needsComplexity() {
  const av = window._bcpAttractorValues || {};
  // (Entropy-scaled timing no longer reads the probe: it runs on Maia's entropy,
  // which every Maia path already has.)
  if ((av['compwin'] || 0) !== 0) {
    return true;
  }
  // Stalemate seeking needs the eval to know when desperation kicks in
  if (typeof botStaleSeek !== 'undefined' && botStaleSeek) return true;
  // A rule with a winning/losing/equal condition needs the eval probe: a
  // board-feature rule with a value, or any trait, piece or Strength rule (one
  // at 0 still switches its control off when it holds).
  const cc = window._bcpCustomControls || [];
  return cc.some(c => c && c.result && c.result !== 'any' &&
    (+c.value || (typeof botRuleIsOverride === 'function' && botRuleIsOverride(c))));
}

// Scales base Maia temperature up/down based on position complexity + attractor values
function complexityAdjustedTemp(baseTemp) {
  const av = window._bcpAttractorValues || {};
  const compwinV = av['compwin'] || 0;
  if (compwinV === 0 || sfCplxScore === null) return baseTemp;
  let temp = baseTemp;
  // Result-conditioned complexity. This is what makes the control distinct from
  // Chaos: Chaos likes sharp positions all the time, this one only cares once
  // the game has a direction.
  //
  // The losing half never existed. The condition was `> 50` alone, so the
  // comment's own promise to "avoid when losing" was never code, and the most
  // recognisably human thing the control could do — muddying the water when
  // you are getting beaten — could not happen at all.
  //
  //   positive (Front-runner): complicate while winning, simplify while losing
  //   negative (Swindler):     simplify while winning, complicate while losing
  if (compwinV !== 0 && sfCplxEval !== null) {
    const cplxSignal = Math.tanh((sfCplxScore - 0.5) * 4);
    if (sfCplxEval > 50)        temp *= Math.exp( compwinV * 0.08 * cplxSignal);
    else if (sfCplxEval < -50)  temp *= Math.exp(-compwinV * 0.08 * cplxSignal);
  }
  return Math.max(0.1, Math.min(5.0, temp));
}

// ── Board state to FEN ───────────────────────────────────────────────────────
function boardToFen(bd, turnColor, cst, ep, halfmove = 0, fullmove = 1) {
  const rows = [];
  for (let r = 0; r < 8; r++) {
    let row = '', empty = 0;
    for (let c = 0; c < 8; c++) {
      const p = bd[rcSq(r, c)];
      if (!p) { empty++; }
      else {
        if (empty) { row += empty; empty = 0; }
        const ch = p.piece === 'N' ? 'n' : p.piece.toLowerCase();
        row += p.color === 'w' ? ch.toUpperCase() : ch;
      }
    }
    if (empty) row += empty;
    rows.push(row);
  }
  // KQkq; in a Chess960 game X-FEN, which names a rook's file when K/Q would
  // not say which rook it is (castlingFieldFor, 20-chess-core).
  const castStr = castlingFieldFor(bd, cst);
  const epStr = ep >= 0 ? (String.fromCharCode(97 + ep % 8) + (8 - Math.floor(ep / 8))) : '-';
  return rows.join('/') + ' ' + turnColor + ' ' + castStr + ' ' + epStr + ' ' + halfmove + ' ' + fullmove;
}

// ── UCI move to from/to squares ──────────────────────────────────────────────
function uciToSq(uci) {
  if (!uci || uci.length < 4) return null;
  const fc = uci.charCodeAt(0) - 97;
  const fr = 8 - parseInt(uci[1]);
  const tc = uci.charCodeAt(2) - 97;
  const tr = 8 - parseInt(uci[3]);
  const promo = uci.length === 5 ? uci[4].toUpperCase() : null;
  return { from: rcSq(fr, fc), to: rcSq(tr, tc), promo };
}

// ── Maia-2 via Lichess API ───────────────────────────────────────────────────
// Uses Lichess cloud eval as a proxy — returns top moves with probabilities
// ── Maia3 ONNX Engine ────────────────────────────────────────────────────────
// Runs real Maia3 inference in-browser via Web Worker + ONNX Runtime Web.
// Falls back to Lichess Explorer API if model not loaded.

var _maiaWorker = null;
var _maiaReady = false;
var _maiaStatus = 'idle'; // idle | loading | downloading | ready | error
var _maiaPendingInferences = new Map();
var _maiaNextId = 0;
var _maiaProgress = 0;

// Move mapping: loaded from /data/all_moves_maia3.json
var _maia3MoveIndex = null;       // { "e2e4": 1234, ... }
var _maia3MoveReversed = null;    // { "1234": "e2e4", ... }

// Mirror helpers (from tensor.ts)
function _maiaSquare(sq) {
  return sq[0] + (9 - parseInt(sq[1]));
}
function _maiaMove(uci) {
  var from = _maiaSquare(uci.slice(0,2));
  var to   = _maiaSquare(uci.slice(2,4));
  return from + to + (uci.length > 4 ? uci[4] : '');
}
function _maiaSwapRank(rank) {
  var out = '';
  for (var i = 0; i < rank.length; i++) {
    var c = rank[i];
    if (c >= 'A' && c <= 'Z') out += c.toLowerCase();
    else if (c >= 'a' && c <= 'z') out += c.toUpperCase();
    else out += c;
  }
  return out;
}
function _maiaSwapCastling(c) {
  if (c === '-') return '-';
  var r = new Set(c.split(''));
  var s = new Set();
  if (r.has('K')) s.add('k'); if (r.has('Q')) s.add('q');
  if (r.has('k')) s.add('K'); if (r.has('q')) s.add('Q');
  var out = '';
  if (s.has('K')) out += 'K'; if (s.has('Q')) out += 'Q';
  if (s.has('k')) out += 'k'; if (s.has('q')) out += 'q';
  return out || '-';
}
function _maiaFlipFen(fen) {
  var parts = fen.split(' ');
  var ranks = parts[0].split('/');
  var flipped = ranks.slice().reverse().map(_maiaSwapRank).join('/');
  var activeColor = parts[1] === 'w' ? 'b' : 'w';
  var castling = _maiaSwapCastling(parts[2]);
  var ep = parts[3] !== '-' ? _maiaSquare(parts[3]) : '-';
  return flipped + ' ' + activeColor + ' ' + castling + ' ' + ep + ' ' + parts[4] + ' ' + parts[5];
}

// Encode FEN into Maia3 (64×12) board token tensor
function _maiaEncode(fen) {
  // Mirror if black to move — Maia3 always sees board from white's perspective
  var workFen = fen.split(' ')[1] === 'b' ? _maiaFlipFen(fen) : fen;
  var tokens = new Float32Array(64 * 12);
  var pieceTypes = ['P','N','B','R','Q','K','p','n','b','r','q','k'];
  var rows = workFen.split(' ')[0].split('/');
  for (var rank = 0; rank < 8; rank++) {
    var row = 7 - rank;
    var file = 0;
    for (var ci = 0; ci < rows[rank].length; ci++) {
      var ch = rows[rank][ci];
      var n = parseInt(ch);
      if (isNaN(n)) {
        var pi = pieceTypes.indexOf(ch);
        if (pi >= 0) tokens[(row * 8 + file) * 12 + pi] = 1.0;
        file++;
      } else {
        file += n;
      }
    }
  }
  return { tokens: tokens, workFen: workFen };
}

// Build legal moves mask (4352 entries) — always in model's coordinate space
function _maiaLegalMask(fen) {
  if (!_maia3MoveIndex) return null;

  var parts = fen.split(' ');
  var sideToMove = parts[1];
  var isBlack = sideToMove === 'b';
  var castlingStr = parts[2];
  var epStr = parts[3];

  // Build board directly from original FEN (no flipping)
  var tmpBoard = new Array(64).fill(null);
  var pieceMap = {
    'P':{color:'w',piece:'P'},'N':{color:'w',piece:'N'},'B':{color:'w',piece:'B'},
    'R':{color:'w',piece:'R'},'Q':{color:'w',piece:'Q'},'K':{color:'w',piece:'K'},
    'p':{color:'b',piece:'P'},'n':{color:'b',piece:'N'},'b':{color:'b',piece:'B'},
    'r':{color:'b',piece:'R'},'q':{color:'b',piece:'Q'},'k':{color:'b',piece:'K'},
  };
  var rows = parts[0].split('/');
  for (var rank = 0; rank < 8; rank++) {
    // FEN rank0 = rank8 = Blundermind row=0
    var file = 0;
    for (var ci = 0; ci < rows[rank].length; ci++) {
      var ch = rows[rank][ci];
      var n = parseInt(ch);
      if (isNaN(n)) { tmpBoard[rank * 8 + file] = pieceMap[ch] || null; file++; }
      else file += n;
    }
  }

  var cst = parseCastlingField(castlingStr, tmpBoard).cst;
  var epSqTmp = -1;
  if (epStr !== '-') {
    var ef = epStr.charCodeAt(0) - 'a'.charCodeAt(0);
    var er = 8 - parseInt(epStr[1]); // rank -> Blundermind row
    epSqTmp = er * 8 + ef;
  }

  var mask = new Float32Array(4352);
  var files = 'abcdefgh';

  function sqToUci(sq) {
    return files[sq % 8] + (8 - Math.floor(sq / 8));
  }

  // Mirror a UCI move string into model coordinate space (flip ranks 1<->8, 2<->7, etc.)
  function toModelSpace(uci) {
    var fromFile = uci[0], fromRank = String(9 - parseInt(uci[1]));
    var toFile   = uci[2], toRank   = String(9 - parseInt(uci[3]));
    var promo = uci.length > 4 ? uci[4] : '';
    return fromFile + fromRank + toFile + toRank + promo;
  }

  // Chess960 castles. Maia learned castling from standard games, where O-O is
  // the king's two-square step (e1g1). A Chess960 castle is played here as king
  // takes rook (e1h1), a from-to pair Maia only ever saw as a rook or queen
  // sliding along the rank. So each castle is asked for under the standard
  // spelling, king onto its castled square, wherever that is free to mean the
  // castle: not when the king already stands there, nor when it is also an
  // ordinary king step. castleMap turns Maia's answer back (_maiaProcess).
  var castleMap = {};
  for (var sq = 0; sq < 64; sq++) {
    var p = tmpBoard[sq];
    if (!p || p.color !== sideToMove) continue;
    var moves = legalMovesFor(sq, tmpBoard, epSqTmp, cst);
    for (var mi = 0; mi < moves.length; mi++) {
      var fromStr = sqToUci(sq);
      var toStr   = sqToUci(moves[mi]);
      var _rk = tmpBoard[moves[mi]];
      if (p.piece === 'K' && _rk && _rk.color === p.color) {
        var _dest = Math.floor(sq / 8) * 8 + (moves[mi] > sq ? 6 : 2);
        if (_dest !== sq && moves.indexOf(_dest) < 0) {
          var _alias = fromStr + sqToUci(_dest);
          castleMap[_alias] = fromStr + toStr;
          toStr = sqToUci(_dest);
        }
      }
      var isPromo = p.piece === 'P' && (
        (sideToMove === 'w' && Math.floor(moves[mi] / 8) === 0) ||
        (sideToMove === 'b' && Math.floor(moves[mi] / 8) === 7)
      );
      if (isPromo) {
        ['q','r','b','n'].forEach(function(pr) {
          var uci = fromStr + toStr + pr;
          var modelUci = isBlack ? toModelSpace(uci) : uci;
          var idx = _maia3MoveIndex[modelUci];
          if (idx !== undefined) mask[idx] = 1.0;
        });
      } else {
        var uci = fromStr + toStr;
        var modelUci = isBlack ? toModelSpace(uci) : uci;
        var idx = _maia3MoveIndex[modelUci];
        if (idx !== undefined) mask[idx] = 1.0;
      }
    }
  }
  mask.castleMap = castleMap;
  return mask;
}

// Process Maia3 outputs into move probability dict
function _maiaProcess(fen, logitsMove, logitsValue, legalMask) {
  var isBlack = fen.split(' ')[1] === 'b';

  // Get legal move indices (these are already in model coordinate space)
  var legalIdx = [];
  for (var i = 0; i < legalMask.length; i++) {
    if (legalMask[i] > 0) legalIdx.push(i);
  }
  if (!legalIdx.length) return null;

  // Softmax over legal logits only
  var legalLogits = legalIdx.map(function(i) { return logitsMove[i]; });
  var maxL = Math.max.apply(null, legalLogits);
  var expL = legalLogits.map(function(l) { return Math.exp(l - maxL); });
  var sumE = expL.reduce(function(a,b) { return a+b; }, 0);

  var probs = {};
  for (var j = 0; j < legalIdx.length; j++) {
    var moveStr = _maia3MoveReversed[String(legalIdx[j])];
    if (!moveStr) continue;

    // If Black, mirror the model-space move back to real board coordinates
    if (isBlack) {
      var fromFile = moveStr[0], fromRank = String(9 - parseInt(moveStr[1]));
      var toFile   = moveStr[2], toRank   = String(9 - parseInt(moveStr[3]));
      var promo = moveStr.length > 4 ? moveStr[4] : '';
      moveStr = fromFile + fromRank + toFile + toRank + promo;
    }
    // A Chess960 castle asked for under its standard spelling (_maiaLegalMask).
    if (legalMask.castleMap && legalMask.castleMap[moveStr]) moveStr = legalMask.castleMap[moveStr];

    probs[moveStr] = expL[j] / sumE;
  }
  return probs;
}

// ELO conditioning test — runs same position at 600 and 2600, logs differences
async function maiaEloTest() {
  if (!_maiaReady) { console.log('[ELO TEST] Model not ready'); return; }
  if (!_maia3MoveIndex) await _maiaLoadMappings();

  // The key test: do different ELOs produce meaningfully different move probabilities?
  // We test the SAME position at 600 vs 2600.
  // If the model's ELO embedding is collapsed (1 row), all ELOs give identical output.
  // If working, probabilities should differ significantly.

  var testFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';
  var legalMask = _maiaLegalMask(testFen);

  console.log('[ELO TEST] Running 600 vs 2600 comparison...');
  var results = {};
  for (var elo of [600, 2600]) {
    var id = _maiaNextId++;
    var tokens = _maiaEncode(testFen).tokens;
    var result = await new Promise(function(resolve, reject) {
      _maiaPendingInferences.set(id, { resolve, reject });
      _maiaWorker.postMessage({
        type: 'inference', id,
        tokens: tokens.buffer,
        eloSelfs: Float32Array.from([elo]).buffer,
        eloOppos: Float32Array.from([elo]).buffer,
        batchSize: 1
      }, [tokens.buffer]);
    });
    results[elo] = Array.from(result.logitsMove);
  }

  // Compare raw logits between 600 and 2600
  var logits600  = results[600];
  var logits2600 = results[2600];
  var maxDiff = 0, sumDiff = 0;
  for (var i = 0; i < logits600.length; i++) {
    var diff = Math.abs(logits600[i] - logits2600[i]);
    maxDiff = Math.max(maxDiff, diff);
    sumDiff += diff;
  }
  var avgDiff = sumDiff / logits600.length;

  console.log('[ELO TEST] Logit comparison 600 vs 2600:');
  console.log('  Max difference:', maxDiff.toFixed(6));
  console.log('  Avg difference:', avgDiff.toFixed(6));
  if (maxDiff < 0.001) {
    console.log('  *** IDENTICAL LOGITS — ELO embedding is collapsed (1-row table) ***');
    console.log('  *** The model file needs to be replaced with the full version ***');
  } else if (maxDiff < 0.1) {
    console.log('  *** VERY SMALL DIFFERENCES — ELO conditioning is very weak ***');
  } else {
    console.log('  *** SIGNIFICANT DIFFERENCES — ELO conditioning is working ***');
  }
}

// ── Model prefetch ───────────────────────────────────────────────────────────
// The 23MB Maia download was a manual button the user had to find before any
// Maia bot would work — so a fresh install could not play one at all until it
// went looking. Installing the app IS the commitment, so fetch it in the
// background on first launch and let Stockfish bots cover the wait.
//
// Deliberately NOT done on the open web: most visitors never open a Maia bot,
// and pushing 23MB at everyone who lands on the page is both rude to them and
// expensive to serve.
var _maiaPrefetchArmed = false;
var _maiaPrefetchTried = false;
var _maiaPrefetchWaiting = false;   // parked until the phone is off cellular

function maiaMaybePrefetch() {
  if (_maiaPrefetchTried) return;
  if (typeof bmIsAppContext !== 'function' || !bmIsAppContext()) return;
  // Honour the platform's data preferences rather than assuming wifi.
  try {
    var c = navigator.connection;
    if (c && (c.saveData || /^(slow-)?2g$/.test(c.effectiveType || ''))) return;
    // effectiveType is a SPEED estimate, so LTE reads '4g' exactly like Wi-Fi
    // and the test above waves it through. `type` is the bearer, and Chrome on
    // Android reports it. 23MB of someone's data plan on first launch is not
    // ours to spend: park until the connection changes to something that is
    // not cellular and is actually up. An explicit download from the bot panel
    // is still the user's call and is not affected.
    if (c && (c.type === 'cellular' || c.type === 'none')) {
      if (!_maiaPrefetchWaiting && typeof c.addEventListener === 'function') {
        _maiaPrefetchWaiting = true;
        c.addEventListener('change', function onConn() {
          if (c.type === 'cellular' || c.type === 'none') return;
          c.removeEventListener('change', onConn);
          _maiaPrefetchWaiting = false;
          maiaMaybePrefetch();
        });
      }
      return;
    }
  } catch (e) {}
  _maiaPrefetchTried = true;
  _maiaPrefetchArmed = true;
  // The worker may already be up — opening the Bot Builder starts it for a
  // cache check, and with the wait above that can easily come first. Its
  // 'no-cache' answer has then been and gone, so maiaInit() below would no-op
  // and the prefetch would silently never happen. Start the download directly.
  if (_maiaWorker && _maiaStatus === 'no-cache') {
    _maiaPrefetchArmed = false;
    try { _maiaWorker.postMessage({ type: 'download' }); } catch (e) {}
    return;
  }
  // maiaInit's cache check answers 'ready' (already have it) or 'no-cache',
  // and the status handler starts the fetch on the latter.
  maiaInit();
}

// Maia 3's network file. Since Dec 2026 it is the 8-bit copy: the same
// weights at 8 bits instead of float16, 23.4 MB instead of 45.7, rebuilt to
// the same network when the session loads (maia-worker.js has the numbers).
// A browser that already stored the float16 original keeps using that one
// (MAIA3_LEGACY), so nobody downloads Maia twice. The worker URL carries the
// version so a worker the browser cached under the old page cannot answer
// this page (the server lets browsers keep /maia-worker.js for a day).
var MAIA3_MODEL_URL = '/models/maia3-int8.onnx';
var MAIA3_MODEL_VERSION = '3-int8';
var MAIA3_LEGACY = [{ url: '/models/maia3_simplified.onnx', version: '3' }];
var _maiaRunningVersion = null;   // which stored copy the worker loaded

// Initialize the Maia worker
function maiaInit() {
  if (_maiaWorker) return;
  try {
    _maiaWorker = new Worker('/maia-worker.js?model=' + MAIA3_MODEL_VERSION);
    _maiaWorker.onmessage = function(e) {
      var msg = e.data;
      if (msg.type === 'status') {
        _maiaStatus = msg.status;
        if (msg.version) _maiaRunningVersion = msg.version;
        // Set the ready flag BEFORE pushing status to the UI/iframe — the push
        // includes `ready: _maiaReady`, and sending {status:'ready', ready:false}
        // left the panel's download overlay stuck on top of the Elometer until
        // some later push happened to correct it.
        _maiaReady = (msg.status === 'ready');
        // First launch in the app and the model is not cached — start pulling
        // it now rather than waiting for the user to find the button.
        if (msg.status === 'no-cache' && _maiaPrefetchArmed) {
          _maiaPrefetchArmed = false;
          try { _maiaWorker.postMessage({ type: 'download' }); } catch (e) {}
        }
        _maiaUpdateStatusUI();
        if (msg.status === 'ready') {
          // After a successful download (not just a cache hit on reload) request
          // persistent storage so the browser won't evict the 23 MB model.
          // Only call persist() once — it's a no-op if already granted.
          if (navigator.storage && navigator.storage.persist) {
            navigator.storage.persist().catch(function(){});
          }
        }
      } else if (msg.type === 'progress') {
        _maiaProgress = msg.progress;
        _maiaUpdateStatusUI();
      } else if (msg.type === 'inference-result') {
        var pending = _maiaPendingInferences.get(msg.id);
        if (pending) {
          pending.resolve({
            logitsMove: new Float32Array(msg.logitsMove),
            logitsValue: new Float32Array(msg.logitsValue)
          });
          _maiaPendingInferences.delete(msg.id);
        }
      } else if (msg.type === 'error') {
        console.warn('Maia worker error:', msg.message);
        if (msg.id !== undefined) {
          var p = _maiaPendingInferences.get(msg.id);
          if (p) { p.reject(new Error(msg.message)); _maiaPendingInferences.delete(msg.id); }
        }
      }
    };
    _maiaWorker.onerror = function(err) {
      console.warn('Maia worker crashed:', err);
      _maiaStatus = 'error'; _maiaReady = false;
      _maiaUpdateStatusUI();
    };
    _maiaWorker.postMessage({ type: 'init', modelUrl: MAIA3_MODEL_URL, modelVersion: MAIA3_MODEL_VERSION,
                              legacy: MAIA3_LEGACY });
  } catch(err) {
    console.warn('Could not start Maia worker:', err);
    _maiaStatus = 'error';
  }
}

// Load move mapping JSONs (fetched once, cached)
async function _maiaLoadMappings() {
  if (_maia3MoveIndex && _maia3MoveReversed) return true;
  try {
    var [r1, r2] = await Promise.all([
      fetch('/data/all_moves_maia3.json'),
      fetch('/data/all_moves_maia3_reversed.json')
    ]);
    _maia3MoveIndex    = await r1.json();
    _maia3MoveReversed = await r2.json();
    return true;
  } catch(e) {
    console.warn('Could not load Maia3 move mappings:', e);
    return false;
  }
}

// Download model on user request
async function maiaDownloadModel() {
  var btn = document.getElementById('maiaDownloadBtn');
  if (btn) btn.disabled = true;
  if (!_maiaWorker) maiaInit();
  await _maiaLoadMappings();
  if (_maiaWorker) _maiaWorker.postMessage({ type: 'download' });
}

// Update download button / status display
function _maiaUpdateStatusUI() {
  // Ghost "model missing" hint clears itself the moment the model is ready
  if (_maiaStatus === 'ready') {
    var _gh = document.getElementById('ghostMaiaHint');
    if (_gh) _gh.style.display = 'none';
  }
  // Update both the maia tab and maia3 tab status elements
  var statusEl  = document.getElementById('maiaStatusText');
  var statusEl3 = document.getElementById('maia3StatusText');
  var btn   = document.getElementById('maiaDownloadBtn');
  var btn3  = document.getElementById('maia3DownloadBtn');
  var labels = {
    'idle': 'Not loaded', 'loading': 'Loading from cache…',
    'no-cache': 'Not downloaded', 'downloading': 'Downloading… ' + _maiaProgress + '%',
    'ready': '✓ Ready', 'error': '✗ Error loading model'
  };
  var txt = labels[_maiaStatus] || _maiaStatus;
  var clr = _maiaStatus === 'ready' ? '#5ad490' : _maiaStatus === 'error' ? '#e04040' : 'var(--text-dim)';
  if (statusEl)  { statusEl.textContent  = txt; statusEl.style.color  = clr; }
  if (statusEl3) { statusEl3.textContent = txt; statusEl3.style.color = clr; }
  var disabled = (_maiaStatus === 'downloading' || _maiaStatus === 'ready');
  var btnTxt = _maiaStatus === 'ready' ? '✓ Model ready' : 'Download Maia3 (~23MB)';
  if (btn)  { btn.disabled  = disabled; btn.textContent  = btnTxt; }
  if (btn3) { btn3.disabled = disabled; btn3.textContent = btnTxt; }
  // Enable/dim Maia row tabs based on model readiness
  var maiaTabsReady = (_maiaStatus === 'ready');
  ['btab-maia3','btab-maia'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) {
      el.style.opacity = maiaTabsReady ? '1' : '0.5';
      el.title = maiaTabsReady ? '' : 'Download Maia3 model to enable';
    }
  });
  // Push live status to new bot control panel iframe
  try {
    var _bcpIframe = document.getElementById('botModalFrame');
    if (_bcpIframe && _bcpIframe.contentWindow) {
      _bcpIframe.contentWindow.postMessage({
        type: 'maiaStatus', status: _maiaStatus, ready: _maiaReady, progress: _maiaProgress
      }, location.origin);
    }
  } catch(e) {}
  // The quick-start block offers Maia only while the model is actually here,
  // and shows the download percentage in the same slot while it is arriving.
  // Both are read off _maiaStatus, so every status change has to repaint it —
  // otherwise the ratings appear only on whatever next happens to sync.
  if (typeof quickBotSync === 'function') quickBotSync();
  return; // skip old code below
}

// Main Maia3 inference — returns move probs dict or null
// `elo` is optional. Without it the rating comes from the lcSelectedRating
// global, which the move paths set around each call; a caller that is not part
// of that dance (the premove) passes its rating here instead of borrowing it.
// `net` is the bot's network (botMaiaNet): 'stoat' asks Stoat when it is
// downloaded, and Maia 3 answers otherwise. maiaLastNetLabel says
// which one did, for the move log.
async function maia3GetMoveProbs(fen, elo, net) {
  if (net === 'stoat' && _stoat.ready) return stoatGetMoveProbs(fen, elo);
  maiaLastNetLabel = 'Maia3';
  if (!_maiaReady || !_maiaWorker) return null;
  if (!_maia3MoveIndex) {
    var ok = await _maiaLoadMappings();
    if (!ok) return null;
  }
  try {
    var eloSelf = parseInt(elo != null ? elo : lcSelectedRating) || 1200;
    var eloOppo = eloSelf;

    var encoded = _maiaEncode(fen);
    var tokens = encoded.tokens;
    var workFen = encoded.workFen;

    var legalMask = _maiaLegalMask(fen);  // use original FEN — real board coords
    if (!legalMask) return null;

    var id = _maiaNextId++;
    var t0 = Date.now();
    var result = await new Promise(function(resolve, reject) {
      _maiaPendingInferences.set(id, { resolve, reject });
      _maiaWorker.postMessage({
        type: 'inference', id,
        tokens: tokens.buffer, eloSelfs: Float32Array.from([eloSelf]).buffer,
        eloOppos: Float32Array.from([eloOppo]).buffer, batchSize: 1
      }, [tokens.buffer]);
    });

    return _maiaProcess(fen, result.logitsMove, result.logitsValue, legalMask);
  } catch(e) {
    console.warn('Maia3 inference error:', e);
    return null;
  }
}

// Many positions in ONE model call: items = [{fen, elo}], returns the same
// thing maia3GetMoveProbs gives for each (null where one cannot be read).
// For callers that know their positions in advance (Style Fit); one call over
// a batch costs far less than the same number of single calls. Each position
// is scored exactly as it would be alone: batch rows do not see each other.
async function maia3GetMoveProbsBatch(items, lane) {
  var out = new Array(items.length).fill(null);
  // lane = an extra worker from maiaExtraLane(); without one, the page's own
  var W = lane || { worker: _maiaWorker, pending: _maiaPendingInferences, next: null };
  if (!items.length || !_maiaReady || !W.worker) return out;
  if (!_maia3MoveIndex) { if (!(await _maiaLoadMappings())) return out; }
  try {
    var keep = [], toks = [], elos = [], masks = [];
    items.forEach(function(it, i) {
      var mask = _maiaLegalMask(it.fen);
      if (!mask) return;
      keep.push(i); masks.push(mask);
      toks.push(_maiaEncode(it.fen).tokens);
      elos.push(parseInt(it.elo) || 1200);
    });
    if (!keep.length) return out;
    var B = keep.length, per = toks[0].length, all = new Float32Array(B * per);
    toks.forEach(function(t, j) { all.set(t, j * per); });
    var id = lane ? lane.next++ : _maiaNextId++;
    var result = await new Promise(function(resolve, reject) {
      W.pending.set(id, { resolve, reject });
      W.worker.postMessage({
        type: 'inference', id,
        tokens: all.buffer, eloSelfs: Float32Array.from(elos).buffer,
        eloOppos: Float32Array.from(elos).buffer, batchSize: B
      }, [all.buffer]);
    });
    var mLen = result.logitsMove.length / B, vLen = result.logitsValue.length / B;
    keep.forEach(function(i, j) {
      out[i] = _maiaProcess(items[i].fen, result.logitsMove.subarray(j * mLen, (j + 1) * mLen),
                            result.logitsValue.subarray(j * vLen, (j + 1) * vLen), masks[j]);
    });
  } catch (e) { console.warn('Maia3 batch inference error:', e); }
  return out;
}

// A second (third, …) Maia worker for callers that run many positions at
// once. Each is a full copy of the model, running on its own thread; the model
// comes from the browser's stored copy, so it only works once Maia is downloaded.
// Resolves a lane for maia3GetMoveProbsBatch, or null if it cannot start.
function maiaExtraLane() {
  return new Promise(function(resolve) {
    var done = false, finish = function(v) { if (!done) { done = true; resolve(v); } };
    try {
      var w = new Worker('/maia-worker.js?model=' + MAIA3_MODEL_VERSION);
      var lane = { worker: w, pending: new Map(), next: 1 };
      w.onmessage = function(e) {
        var msg = e.data;
        if (msg.type === 'status') {
          if (msg.status === 'ready') finish(lane);
          else if (msg.status === 'no-cache' || msg.status === 'error') { try { w.terminate(); } catch (x) {} finish(null); }
        } else if (msg.type === 'inference-result') {
          var p = lane.pending.get(msg.id);
          if (p) { p.resolve({ logitsMove: new Float32Array(msg.logitsMove), logitsValue: new Float32Array(msg.logitsValue) }); lane.pending.delete(msg.id); }
        } else if (msg.type === 'error') {
          var q = msg.id !== undefined ? lane.pending.get(msg.id) : null;
          if (q) { q.reject(new Error(msg.message)); lane.pending.delete(msg.id); } else finish(null);
        }
      };
      w.onerror = function() { finish(null); };
      w.postMessage({ type: 'init', modelUrl: MAIA3_MODEL_URL, modelVersion: MAIA3_MODEL_VERSION, legacy: MAIA3_LEGACY });
      setTimeout(function() { if (!done) { try { w.terminate(); } catch (x) {} finish(null); } }, 60000);
    } catch (e) { finish(null); }
  });
}
function maiaLaneClose(lane) { try { lane.worker.terminate(); } catch (e) {} }

// ── What Maia sees after each candidate move (Nov 2026) ─────────────────────
// Two personality traits score a move by the position it leaves the opponent,
// read by Maia from their side of the board: Confounder by Maia's entropy
// there (how many replies look playable to them, in nats), Sharp by Maia's
// draw chance (its value head, [loss, draw, win] for the side to move, which
// _maiaProcess otherwise sets aside). One batched inference for all of them.
// A move that ends the game is not asked: mate is decisive with no reply to
// find, stalemate a certain draw.
//
// Returns { uci: { h, draw, oppLoss, oppWin, terminal? } }, or null without Maia. Reads the FEN, never the
// live board, so a premove's hypothetical position is safe to ask about.
// `net` as in maia3GetMoveProbs: a Stoat bot reads these positions with its
// own network, board only (they are hypothetical, so there is no history or
// clock to give it).
async function maia3ChildStats(fen, ucis, elo, net) {
  const useStoat = net === 'stoat' && _stoat.ready;
  if (!(useStoat || (_maiaReady && _maiaWorker)) || !ucis || !ucis.length) return null;
  if (!_maia3MoveIndex && !(await _maiaLoadMappings())) return null;
  try {
    const parts = String(fen).split(' ');
    const bd = {};
    const rows = parts[0].split('/');
    for (let r = 0; r < 8; r++) {
      let c = 0;
      for (const ch of rows[r]) {
        if ('12345678'.includes(ch)) c += +ch;
        else { bd[r * 8 + c] = { piece: ch.toUpperCase(), color: ch === ch.toUpperCase() ? 'w' : 'b' }; c++; }
      }
    }
    const tn = parts[1] || 'w', nt = tn === 'w' ? 'b' : 'w';
    const cst = parseCastlingField(parts[2] || '-', bd).cst;
    const ep = (parts[3] && parts[3] !== '-') ? fileRankToSq(parts[3]) : -1;
    const out = {}, kids = [];
    for (const u of ucis) {
      const mv = uciToSq(u);
      const p = mv && bd[mv.from];
      if (!p || p.color !== tn) continue;
      const nb = applyMove(mv.from, mv.to, bd, ep, mv.promo || 'Q');
      const ncst = updateCastling(mv.from, mv.to, p, cst);
      const nep = computeEP(mv.from, mv.to, bd);
      if (!allLegalMoves(nb, nt, nep, ncst).length) {
        const mate = inCheck(nb, nt);
        out[u] = { h: 0, draw: mate ? 0 : 1, oppLoss: mate ? 1 : 0, oppWin: 0, terminal: true };
        continue;
      }
      const cfen = boardToFen(nb, nt, ncst, nep);
      const mask = _maiaLegalMask(cfen);
      if (mask) kids.push({ u, cfen, mask });
    }
    if (!kids.length) return out;
    const n = kids.length, W = useStoat ? STOAT_WIDTH : 12, PER = 64 * W;
    const is960 = typeof chess960 !== 'undefined' && !!chess960;
    const tokens = new Float32Array(n * PER);
    kids.forEach((k, i) => tokens.set(useStoat ? stoatEncodeFull([k.cfen], null, is960)
                                               : _maiaEncode(k.cfen).tokens, i * PER));
    const e = parseInt(elo != null ? elo : lcSelectedRating) || 1200;
    const result = useStoat ? await _stoatRun(tokens, STOAT_WIDTH, n, e, e) : await new Promise(function(resolve, reject) {
      const id = _maiaNextId++;
      _maiaPendingInferences.set(id, { resolve, reject });
      _maiaWorker.postMessage({
        type: 'inference', id, tokens: tokens.buffer,
        eloSelfs: new Float32Array(n).fill(e).buffer, eloOppos: new Float32Array(n).fill(e).buffer, batchSize: n,
      }, [tokens.buffer]);
    });
    const NM = result.logitsMove.length / n, NV = result.logitsValue.length / n;
    kids.forEach((k, i) => {
      const probs = _maiaProcess(k.cfen, result.logitsMove.subarray(i * NM, (i + 1) * NM), null, k.mask);
      let h = 0;
      if (probs) for (const q of Object.values(probs)) if (q > 0) h -= q * Math.log(q);
      const v = result.logitsValue.subarray(i * NV, i * NV + 3);
      const mx = Math.max(v[0], v[1], v[2]);
      const ex = [0, 1, 2].map(j => Math.exp(v[j] - mx));
      const z = ex[0] + ex[1] + ex[2];
      // For the side to move there, the opponent: [loss, draw, win].
      out[k.u] = { h, draw: ex[1] / z, oppLoss: ex[0] / z, oppWin: ex[2] / z };
    });
    return out;
  } catch (err) {
    console.warn('Maia3 child stats error:', err);
    return null;
  }
}

// ── Stoat: our own network, in Maia 3's format ──────────────────────────────
// Trained by us from scratch on Lichess games of all nine variants; the site
// uses it for standard chess and Chess960. It takes Maia 3's input names and
// gives Maia 3's outputs, with more moves after Maia's 4352 (drops and king
// promotions, unused here), so _maiaLegalMask, _maiaProcess, the entropy and
// the value head read it unchanged.
//
// The model file is private and only some servers have it (gate.js). The page
// asks /api/stoat; without a model, Stoat never appears and everything is Maia.
//
// A bot uses it through the Model choice (cfg.maiaNet 'stoat', botMaiaNet
// here). Ghost hints, premove puzzles, the hybrid's Maia slots, Style Fit and
// voice stay on Maia 3. It runs in a second maia-worker.js with its own cache
// entry, so it never touches the Maia 3 copy.
//
// Inputs (stoatEncodeFull): for the position on the board, the last 8
// positions, both clocks, the time control and the seconds spent on each of
// the last 7 moves (_bmPlySpent, 10-app-shell.js). For a hypothetical position
// (a premove's guess, a candidate's reply) there is no history or clock.
var STOAT_MODEL_URL = '/models/stoat.onnx';
var STOAT_WIDTH = 133;
var _stoat = { available: false, version: null, worker: null, status: 'idle', ready: false, progress: 0,
               pending: new Map(), nextId: 0, fetching: false };
// Which network, with which inputs, answered the last maia3GetMoveProbs call.
var maiaLastNetLabel = 'Maia3';

// The Support panel's haiku box said the word: unlock, then choose Stoat.
function stoatFound() {
  return fetch('/api/stoat/found', { method: 'POST' }).then(function (r) {
    if (!r.ok) return false;
    _stoatProbe = null;
    return stoatProbe().then(function (ok) {
      if (ok) botSetMaiaNet('stoat');
      return ok;
    });
  }).catch(function () { return false; });
}

// Asked once, at load. Resolves true when this server has the model.
var _stoatProbe = null;
function stoatProbe() {
  if (!_stoatProbe) {
    _stoatProbe = fetch('/api/stoat').then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        _stoat.available = !!(j && j.available);
        _stoat.version = _stoat.available ? j.version : null;
        _stoat.egg = !!(j && j.egg);   // here, but not yet found in this browser
        return _stoat.available;
      }).catch(function () { _stoatProbe = null; return false; });
  }
  return _stoatProbe;
}

function stoatInit() {
  if (_stoat.worker) return;
  stoatProbe().then(function (ok) {
    if (!ok || _stoat.worker) return;
    try {
      var w = new Worker('/maia-worker.js?model=' + _stoat.version);
      _stoat.worker = w;
      w.onmessage = function (e) {
        var msg = e.data, p;
        if (msg.type === 'status') {
          _stoat.status = msg.status;
          _stoat.ready = (msg.status === 'ready');
          if (msg.status === 'ready') _stoat.fetching = false;
          if (_stoat.ready && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
          _stoatPushStatus();
          // No stored copy: fetch it now, no button.
          if (msg.status === 'no-cache') _stoatFetch();
        } else if (msg.type === 'progress') {
          _stoat.progress = msg.progress;
          _stoatPushStatus();
        } else if (msg.type === 'inference-result') {
          p = _stoat.pending.get(msg.id);
          if (p) {
            _stoat.pending.delete(msg.id);
            p.resolve({ logitsMove: new Float32Array(msg.logitsMove), logitsValue: new Float32Array(msg.logitsValue) });
          }
        } else if (msg.type === 'error') {
          console.warn('Stoat worker error:', msg.message);
          p = msg.id !== undefined ? _stoat.pending.get(msg.id) : null;
          if (p) { _stoat.pending.delete(msg.id); p.reject(new Error(msg.message)); }
          // No id: the load or the download itself failed. Say so, so the
          // panel offers a retry instead of reading "Downloading…" for ever.
          if (msg.id === undefined && !_stoat.ready) {
            _stoat.fetching = false;
            _stoat.status = 'error';
            _stoatPushStatus();
          }
        }
      };
      w.onerror = function (err) {
        console.warn('Stoat worker crashed:', err);
        try { w.terminate(); } catch (e) {}
        if (_stoat.worker === w) _stoat.worker = null;
        _stoat.status = 'error'; _stoat.ready = false; _stoat.fetching = false;
        _stoatPushStatus();
      };
      w.postMessage({ type: 'init', modelUrl: STOAT_MODEL_URL, modelVersion: _stoat.version });
    } catch (err) {
      console.warn('Could not start the Stoat worker:', err);
      _stoat.status = 'error';
      _stoatPushStatus();
    }
  });
}

// Fetch the network into the worker, once at a time.
function _stoatFetch() {
  if (!_stoat.worker || _stoat.ready || _stoat.fetching) return;
  _stoat.fetching = true;
  _maiaLoadMappings().then(function () {
    if (_stoat.worker) _stoat.worker.postMessage({ type: 'download' });
    else _stoat.fetching = false;
  });
}

// Anything that needs Stoat now: the panel's Retry button, the Lichess bridge.
function stoatDownloadModel() {
  if (!_stoat.worker) { stoatInit(); return; }
  if (_stoat.status === 'no-cache' || _stoat.status === 'error') _stoatFetch();
}

function _stoatPushStatus() {
  try {
    var f = document.getElementById('botModalFrame');
    if (f && f.contentWindow) {
      f.contentWindow.postMessage({ type: 'maiaStatus', net: 'stoat', status: _stoat.status,
        ready: _stoat.ready, progress: _stoat.progress }, location.origin);
    }
  } catch (e) {}
  if (typeof quickBotSync === 'function') quickBotSync();
  if (typeof botNetStatusChanged === 'function') botNetStatusChanged();
}

function _stoatRun(tokens, width, n, eloSelf, eloOppo) {
  var id = _stoat.nextId++;
  return new Promise(function (resolve, reject) {
    _stoat.pending.set(id, { resolve: resolve, reject: reject });
    _stoat.worker.postMessage({
      type: 'inference', id: id, tokens: tokens.buffer, width: width, batchSize: n,
      eloSelfs: new Float32Array(n).fill(eloSelf).buffer, eloOppos: new Float32Array(n).fill(eloOppo).buffer,
    }, [tokens.buffer]);
  });
}

// A FEN's board as { sq: {piece, color} } (the site's squares: 0 = a8).
function _stoatBoard(fen) {
  var bd = {}, rows = String(fen).split(' ')[0].split('/');
  for (var r = 0; r < 8; r++) {
    var c = 0;
    for (var i = 0; i < rows[r].length; i++) {
      var ch = rows[r][i];
      if ('12345678'.indexOf(ch) >= 0) c += +ch;
      else { bd[r * 8 + c] = { piece: ch.toUpperCase(), color: ch === ch.toUpperCase() ? 'w' : 'b' }; c++; }
    }
  }
  return bd;
}

// Per square, in the side to move's view (a1 = 0, mirrored when Black is to
// move, as _maiaEncode): [rook that can still castle, legal en-passant target].
// The FEN names an en-passant square after every double step; the network was
// told one only when a capture there is actually legal.
function _stoatFlags(fen) {
  var parts = String(fen).split(' ');
  var bd = _stoatBoard(fen), tn = parts[1] || 'w';
  var pc = parseCastlingField(parts[2] || '-', bd);
  var out = new Float32Array(64 * 2);
  var view = function (sq) { return tn === 'b' ? sq : (7 - Math.floor(sq / 8)) * 8 + sq % 8; };
  ['wK', 'wQ', 'bK', 'bQ'].forEach(function (k) {
    if (!pc.cst[k]) return;
    var sq = (k[0] === 'w' ? 7 : 0) * 8 + pc.files[k];
    var p = bd[sq];
    if (p && p.piece === 'R' && p.color === k[0]) out[view(sq) * 2] = 1;
  });
  var ep = (parts[3] && parts[3] !== '-') ? fileRankToSq(parts[3]) : -1;
  if (ep >= 0) {
    for (var s = 0; s < 64; s++) {
      var q = bd[s];
      if (q && q.piece === 'P' && q.color === tn && legalMovesFor(s, bd, ep, pc.cst).indexOf(ep) >= 0) {
        out[view(ep) * 2 + 1] = 1;
        break;
      }
    }
  }
  return out;
}

// The network's input: 133 values per square (bm960/interface.py).
//   0-95    the last 8 positions' 12 piece planes, oldest first, each in its
//           own side to move's view (a short history repeats the earliest)
//   96-98   base / 100, increment / 100, the mover's clock at the start of
//           its turn / 100 (seconds)
//   99      unused
//   100-101 _stoatFlags of the position to move in
//   102     1 when the clock is known, 0 untimed
//   103     opponent's clock / 100
//   104-110 seconds spent on each of the last 7 moves / 100, the opponent's
//           last move first
//   111     1 in a Chess960 game
//   112-124 other variants' pockets and checks: always 0 here
//   125     1 when Black is to move
//   126-132 other variants: always 0 here
// `history`: FENs oldest first, ending with the position to move in. `clocks`:
// null (untimed) or { base, inc, own, opp, recent: [seconds, ...] | null }.
// tools: test/stoat-encode.test.js checks this against the Python encoder.
function stoatEncodeFull(history, clocks, is960) {
  var W = STOAT_WIDTH, hist = history.slice(-8);
  while (hist.length < 8) hist.unshift(hist[0]);
  var T = new Float32Array(64 * W), s, k;
  for (var b = 0; b < 8; b++) {
    var pl = _maiaEncode(hist[b]).tokens;
    for (s = 0; s < 64; s++) for (k = 0; k < 12; k++) T[s * W + b * 12 + k] = pl[s * 12 + k];
  }
  var fl = _stoatFlags(hist[7]);
  var r = (clocks && clocks.recent) ? clocks.recent.slice(0, 7) : [];
  var black = String(hist[7]).split(' ')[1] === 'b' ? 1 : 0;
  for (s = 0; s < 64; s++) {
    T[s * W + 100] = fl[s * 2]; T[s * W + 101] = fl[s * 2 + 1];
    T[s * W + 111] = is960 ? 1 : 0;
    T[s * W + 125] = black;
    if (!clocks) continue;
    T[s * W + 96] = clocks.base / 100; T[s * W + 97] = clocks.inc / 100; T[s * W + 98] = clocks.own / 100;
    T[s * W + 102] = 1; T[s * W + 103] = clocks.opp / 100;
    for (k = 0; k < r.length; k++) T[s * W + 104 + k] = r[k] / 100;
  }
  return T;
}

// The live game's positions, oldest first, ending with the one on the board,
// replayed from its record the way gameRewindPlies does. Null when that does
// not end at `fen` (a hypothetical position) or anything fails to replay.
function _stoatLiveHistory(fen) {
  if (typeof gameMovesAlgebraic === 'undefined' || typeof FENS === 'undefined') return null;
  var sv = { turn: turn, castling: castling, epSq: epSq };
  try {
    var prefix = (typeof _gameStartSans !== 'undefined' && _gameStartSans) ? _gameStartSans.length : 0;
    var baseFen = (typeof _gameStartFen !== 'undefined' && _gameStartFen) || FENS[0];
    var bd = parseFen(baseFen);       // parseFen writes turn/castling/epSq: put back below
    var t = turn, cst = Object.assign({}, castling), ep = epSq;
    turn = sv.turn; castling = sv.castling; epSq = sv.epSq;
    var fens = [boardToFen(bd, t, cst, ep)];
    var moves = gameMovesAlgebraic.slice(prefix);
    for (var i = 0; i < moves.length; i++) {
      var mv = algebraicToMove(moves[i], bd, t, ep, cst);
      if (!mv) return null;
      var prev = bd;
      bd = applyMove(mv.from, mv.to, prev, ep, mv.promo || 'Q');
      cst = updateCastling(mv.from, mv.to, prev[mv.from], cst);
      ep = computeEP(mv.from, mv.to, prev);
      t = t === 'w' ? 'b' : 'w';
      fens.push(boardToFen(bd, t, cst, ep));
      if (fens.length > 8) fens.shift();
    }
    var a = fens[fens.length - 1].split(' '), f = String(fen).split(' ');
    if (a[0] !== f[0] || a[1] !== f[1]) return null;
    return { fens: fens, plies: gameMovesAlgebraic.length };
  } catch (e) {
    turn = sv.turn; castling = sv.castling; epSq = sv.epSq;
    return null;
  }
}

// Clocks for the side to move in the live game, in seconds, or null untimed.
// `own` is the mover's clock when its turn began, as Lichess's %clk gave the
// network in training. recent is null when a needed move time is missing (a
// position set up or resynced in one go); the first two moves count 0, as on
// Lichess, where they are not timed.
function _stoatLiveClocks(mover, plies) {
  if (typeof clockControl === 'undefined' || clockControl === 'untimed') return null;
  var tc = TIME_CONTROLS[clockControl];
  var base = (tc && tc.time > 0) ? tc.time
    : (typeof botStartClockMs === 'number' && botStartClockMs > 0) ? botStartClockMs / 1000 : 0;
  if (!(base > 0)) return null;
  var onMove = (typeof turn !== 'undefined' && turn === mover);
  var ownNow = mover === 'w' ? clockTimeW : clockTimeB;
  var own = (onMove && clockActive && _clockAnchorMs) ? _clockAnchorSec : ownNow;
  var opp = mover === 'w' ? clockTimeB : clockTimeW;
  var recent = [];
  for (var j = 0; j < 7; j++) {
    var idx = plies - 1 - j;
    if (idx < 0) break;
    var v = (typeof _bmPlySpent !== 'undefined') ? _bmPlySpent[idx] : undefined;
    if (v === undefined) {
      if (idx <= 1) v = 0;
      else { recent = null; break; }
    }
    recent.push(v);
  }
  return { base: base, inc: (typeof clockInc === 'number') ? clockInc : 0, own: own, opp: opp, recent: recent };
}

async function stoatGetMoveProbs(fen, elo) {
  if (!_stoat.ready || !_stoat.worker) return null;
  if (!_maia3MoveIndex && !(await _maiaLoadMappings())) return null;
  try {
    var e = parseInt(elo != null ? elo : lcSelectedRating) || 1200;
    var legalMask = _maiaLegalMask(fen);
    if (!legalMask) return null;
    var is960 = typeof chess960 !== 'undefined' && !!chess960;
    var tokens, label;
    var live = _stoatLiveHistory(fen);
    if (live) {
      var clocks = _stoatLiveClocks(String(fen).split(' ')[1], live.plies);
      tokens = stoatEncodeFull(live.fens, clocks, is960);
      label = clocks ? 'Stoat' : 'Stoat untimed';
    } else {
      tokens = stoatEncodeFull([fen], null, is960); label = 'Stoat board';
    }
    var result = await _stoatRun(tokens, STOAT_WIDTH, 1, e, e);
    maiaLastNetLabel = label;
    return _maiaProcess(fen, result.logitsMove, result.logitsValue, legalMask);
  } catch (err) {
    console.warn('Stoat inference error:', err);
    return null;
  }
}

// ── Which network the bot's Maia engine runs ────────────────────────────────
// What the pickers and the panel show is the chosen network's own state.
function botNetStatus() {
  if (typeof botMaiaNet !== 'undefined' && botMaiaNet === 'stoat') {
    return { status: _stoat.status, ready: _stoat.ready, progress: _stoat.progress };
  }
  return { status: _maiaStatus, ready: _maiaReady, progress: _maiaProgress };
}
function botNetName() { return typeof botMaiaNet !== 'undefined' && botMaiaNet === 'stoat' ? 'Stoat' : 'Maia'; }

// The Model choice: made in the panel, or the default for a new visitor.
function botSetMaiaNet(net) {
  botMaiaNet = (net === 'stoat' && _stoat.available) ? 'stoat' : 'maia3';
  if (botMaiaNet === 'stoat') stoatInit();
  else if (!_maiaWorker) { maiaInit(); _maiaLoadMappings(); }
  botDefaultCut();
  botPushNetsToPanel();
  if (typeof quickBotSync === 'function') quickBotSync();
}

// Stoat now and then draws a very strange move from the far tail, so a bot
// running it leaves out its rarest moves: the builder's Move Distribution Range,
// "Exclude lowest", which the panel sets the same way — 1% up to 1200, rising to
// 3% from 2100 (a flat 3% made a 1200 about 130 points stronger). A bot with its
// own config keeps what it says.
function botStoatCut(elo) {
  return Math.round(1 + 2 * Math.max(0, Math.min(1, ((+elo || 1500) - 1200) / 900)));
}
function botDefaultCut() {
  if (window._lastAppliedBotConfig) return;
  botMinProbPct = botMaiaNet === 'stoat' ? botStoatCut(maia3SelectedRating) : 0;
}

// Everything the panel needs: is there a Stoat, which one is chosen, and how
// far each has got.
function botPushNetsToPanel() {
  try {
    var f = document.getElementById('botModalFrame');
    if (!f || !f.contentWindow) return;
    var w = f.contentWindow;
    w.postMessage({ type: 'netState', available: _stoat.available, net: botMaiaNet }, location.origin);
    w.postMessage({ type: 'maiaStatus', status: _maiaStatus || 'idle', ready: _maiaReady,
      progress: _maiaProgress || 0 }, location.origin);
    w.postMessage({ type: 'maiaStatus', net: 'stoat', status: _stoat.status, ready: _stoat.ready,
      progress: _stoat.progress }, location.origin);
  } catch (e) {}
}

// Where this server has Stoat, it is the model for someone who has not played
// a bot here before, and their first opponent once it has loaded, unless they
// have chosen something else in the meantime.
var _stoatNewVisitor = false;
function stoatStartup() {
  // A pick made by hand (the page also picks for itself at start-up).
  document.addEventListener('change', function (e) {
    if (e.target && (e.target.id === 'quickBotSel' || e.target.id === 'bmwBotSel')) window._botPickedByUser = true;
  }, true);
  var seen = true;
  try { seen = !!localStorage.getItem('bm_lastBot'); } catch (e) {}
  stoatProbe().then(function (ok) {
    if (!ok) return;
    if (!seen && !window._botNetChosen) {
      _stoatNewVisitor = true;
      botSetMaiaNet('stoat');
    } else {
      if (botMaiaNet === 'stoat') stoatInit();
      botPushNetsToPanel();
    }
  });
}
function botNetStatusChanged() {
  if (!_stoatNewVisitor || !_stoat.ready) return;
  _stoatNewVisitor = false;
  var playing = (typeof botActive !== 'undefined' && botActive) ||
                (typeof gameMovesAlgebraic !== 'undefined' && gameMovesAlgebraic.length > 0);
  if (!playing && !window._botPickedByUser && !window._lastAppliedBotConfig && botMaiaNet === 'stoat') quickBotPick('maia:' + QUICK_MAIA_RATINGS[0], true);
}

// ── Lichess Explorer API (was "Maia") ────────────────────────────────────────
let lcSelectedRating = '1200'; // default rating band

// lcSelectedRating is NOT always one of the buttons below. The time-pressure
// curves overwrite it with continuous Elo (pressureEffectiveMaiaEloByThink,
// pressureSlotEloByThink, _maia3GetMoveProbsAtElo all do `String(elo)`), which
// is exactly right for Maia3 — it takes a float Elo — but the explorer's
// `ratings` filter is a fixed ENUM. An off-enum value like 1487 is not clamped
// upstream; it invalidates the filter. Everything going over the wire is
// therefore mapped through here first.
//
// Each group is a FLOOR spanning up to the next one, so we snap DOWN into the
// containing group: rounding 1390 to the nearest group would claim it plays
// like 1400-1599. The top UI band is labelled "2200+", so it asks for 2200 AND
// 2500 — 2200 alone would silently exclude every game above 2500.
const LC_RATING_BUCKETS = [0, 1000, 1200, 1400, 1600, 1800, 2000, 2200, 2500];
function lcRatingParam(elo) {
  var n = parseInt(elo, 10);
  if (!isFinite(n)) return '1200';
  var b = LC_RATING_BUCKETS[0];
  for (var i = 0; i < LC_RATING_BUCKETS.length; i++) {
    if (n >= LC_RATING_BUCKETS[i]) b = LC_RATING_BUCKETS[i];
  }
  return b === 2200 ? '2200,2500' : String(b);
}

// A band of the explorer's rating groups, lowest to highest, as the Main
// Line's third Database choice, "Lichess DB, custom band", sets it (Nov 2026,
// a tester: at one group the 960 book ran out within a move or two; Ben: one
// choice beside the other two, for standard and Chess960 games alike, rather
// than a row of the 960 book's own). `from` and `to` are group floors from
// LC_RATING_BUCKETS, or null for the group the engine's rating is in, as
// lcRatingParam gives it (2200+ is 2200 and 2500). A fixed end is always kept:
// the engine's group stretches to meet it, so "from 1800" with an engine at
// 1500 asks for 1800 alone, and "to 2500+" asks for 1400 up to 2500+. Both
// null is lcRatingParam exactly.
function lcRatingBandParam(elo, from, to) {
  const own = lcRatingParam(elo).split(',').map(Number);
  const ok = v => v != null && v !== '' && LC_RATING_BUCKETS.includes(+v);
  const f = ok(from) ? +from : null, t = ok(to) ? +to : null;
  let lo = f != null ? f : own[0];
  let hi = t != null ? t : own[own.length - 1];
  if (f != null && t == null) hi = Math.max(hi, lo);
  if (t != null && f == null) lo = Math.min(lo, hi);
  if (lo > hi) { const x = lo; lo = hi; hi = x; }
  return LC_RATING_BUCKETS.filter(b => b >= lo && b <= hi).join(',');
}

// Default SF fallback levels for each LC rating band
var LC_FALLBACK_MAP = {
  '400':  1, '1000': 2, '1200': 2,
  '1400': 3, '1600': 4, '1800': 4,
  '2000': 5, '2200': 6
};

// Separate rating state for each LC mode
var lcsfSelectedRating = '1200';  // LC+SF tab
// lcSelectedRating already declared above — used for LC+Maia tab

function lcSetRating(rating) {
  lcSelectedRating = rating;
  document.querySelectorAll('[id^="lcr-"]').forEach(function(b) {
    b.classList.toggle('tc-active', b.id === 'lcr-' + rating);
  });
}

function lcsfSetRating(rating) {
  lcsfSelectedRating = rating;
  document.querySelectorAll('[id^="lcsf-"]').forEach(function(b) {
    b.classList.toggle('tc-active', b.id === 'lcsf-' + rating);
  });
  // Auto-set SF fallback level
  var defaultLevel = LC_FALLBACK_MAP[rating] || 5;
  var slider = document.getElementById('lcsfFallbackLevel');
  var display = document.getElementById('lcsfFallbackVal');
  if (slider) slider.value = defaultLevel;
  if (display) display.textContent = defaultLevel;
}

// Maia3-only tab rating
var maia3SelectedRating = 1200;

function maia3SetRating(rating) {
  maia3SelectedRating = rating;
  document.querySelectorAll('[id^="m3r-"]').forEach(function(b) {
    b.classList.toggle('tc-active', b.id === 'm3r-' + rating);
  });
  // Refresh clock panel name if a bot game is active
  if (typeof botActive !== 'undefined' && botActive &&
      typeof botUpdatePlayerNames === 'function' &&
      typeof botPlayerColor !== 'undefined') {
    botUpdatePlayerNames(botPlayerColor);
  }
}

function lcsfFallbackLevel() {
  var el = document.getElementById('lcsfFallbackLevel');
  return el ? parseInt(el.value) || 5 : 5;
}

function lcFallbackLevel() {
  var el = document.getElementById('lcFallbackLevel');
  return el ? parseInt(el.value) || 5 : 5;
}

// Book lookups are best-effort — every caller below falls back to engine play
// when one fails. That fallback only works if failure is PROMPT, so the network
// leg is bounded explicitly: a VPN whose tunnel outlives its underlying
// transport swallows requests rather than refusing them, and an unbounded fetch
// here stalls the bot's move instead of degrading. Same reasoning as the
// navigation timeout in sw.js.
const BOOK_FETCH_TIMEOUT_MS = 4000;
async function bookFetch(url) {
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), BOOK_FETCH_TIMEOUT_MS);
  try { return await fetch(url, { signal: ctrl.signal }); }
  finally { clearTimeout(timer); }
}

// The explorer writes castling as king-takes-rook: O-O comes back as e8h8 and
// O-O-O as e8a8, from the Lichess and Masters databases alike. Everything else
// here says king-to-g8: the board's legal moves, Maia, and Stockfish, which
// outside Chess960 mode ignores e8h8 altogether. Passed through as it came, a
// book's castling move was a move nothing could play, and the bot sat on it
// forever. So it is translated where it enters, and nothing past here has to
// know.
//
// Read from the SAN, not the squares: e1h1 is also an ordinary move for a rook
// or a queen standing on e1.
//
// A Chess960 game already spells a castle king-takes-rook (setChess960), so the
// 960 book's moves pass through as they came.
function explorerMoveUci(m) {
  if (typeof chess960 !== 'undefined' && chess960) return m.uci;
  const castle = /^O-O(-O)?/.exec(m.san || '');
  return castle ? m.uci.slice(0, 2) + (castle[1] ? 'c' : 'g') + m.uci[3] : m.uci;
}

// How few games still count as book: "Min games" in the builder, one setting for
// the engine's book and the Main Line. A position with fewer games than this, in
// the database and rating band being asked, is out of book, and that book stays
// off for the rest of the game.
//
// Without it a book lasted down to a single game, and a position with one game
// has one move. That is one stranger's choice with nothing for a personality to
// weigh it against, and it overruled whatever the engine behind the book would
// have done.
function bookMinGames() {
  return botOpeningConfig.minGames || 4;
}
function explorerGameCount(moves) {
  return (moves || []).reduce((s, m) => s + m.white + m.draws + m.black, 0);
}

async function maiaGetMoveProbs(fen) {
  // Standard games only. A Chess960 game's book is the Opening Behavior
  // section's Chess960 row, played on the Main Line's path (botGetOpeningMove).
  if (typeof chess960 !== 'undefined' && chess960) return null;
  try {
    // Filter to the selected band only, for more authentic play. lcRatingParam
    // maps continuous Elo onto the explorer's rating enum — see its comment.
    var rating = lcRatingParam(lcSelectedRating);
    // Proxied, never called direct — see the /api/lichess route in server.js.
    var url = '/api/lichess?fen=' + encodeURIComponent(fen) +
              '&ratings=' + encodeURIComponent(rating) + '&speeds=blitz,rapid,classical&moves=15';
    var resp = await bookFetch(url);
    if (!resp.ok) throw new Error('Lichess API error ' + resp.status);
    var data = await resp.json();
    var moves = data.moves || [];
    var total = explorerGameCount(moves);
    if (total < bookMinGames()) return null;
    var probs = {};
    moves.forEach(function(m) { probs[explorerMoveUci(m)] = (m.white + m.draws + m.black) / total; });
    return probs;
  } catch(e) {
    console.warn('Lichess Explorer fallback:', e);
    return null;
  }
}

// ── Phase 2: Opening book ─────────────────────────────────────────────────────

// ECO opening library — nested by family → variation.
// Each entry: { prefix, color, eco }
// 'prefix' is matched against data.opening.eco using startsWith().
// 'color' is which side the bot plays this opening as.
const ECO_LIBRARY = {
  "e4 Openings": {
    "Sicilian Defense": {
      "Sicilian (General)":      { eco: "B20", prefix: "B2",  color: "black" },
      "Najdorf":                 { eco: "B90", prefix: "B9",  color: "black" },
      "Dragon":                  { eco: "B70", prefix: "B7",  color: "black" },
      "Scheveningen":            { eco: "B80", prefix: "B8",  color: "black" },
      "Classical":               { eco: "B58", prefix: "B5",  color: "black" },
      "Kan / Taimanov":          { eco: "B40", prefix: "B4",  color: "black" },
      "Alapin (2.c3)":           { eco: "B22", prefix: "B22", color: "white" },
      "Grand Prix Attack":       { eco: "B23", prefix: "B23", color: "white" },
    },
    "French Defense": {
      "French (General)":        { eco: "C00", prefix: "C0",  color: "black" },
      "Winawer":                 { eco: "C15", prefix: "C15", color: "black" },
      "Classical":               { eco: "C14", prefix: "C14", color: "black" },
      "Tarrasch":                { eco: "C03", prefix: "C03", color: "black" },
      "Advance":                 { eco: "C02", prefix: "C02", color: "black" },
    },
    "Caro-Kann Defense": {
      "Caro-Kann (General)":     { eco: "B10", prefix: "B1",  color: "black" },
      "Classical":               { eco: "B18", prefix: "B18", color: "black" },
      "Advance":                 { eco: "B12", prefix: "B12", color: "black" },
      "Panov Attack":            { eco: "B13", prefix: "B13", color: "black" },
    },
    "Ruy Lopez": {
      "Ruy Lopez (General)":     { eco: "C60", prefix: "C6",  color: "white" },
      "Berlin Defense":          { eco: "C65", prefix: "C65", color: "black" },
      "Marshall Attack":         { eco: "C89", prefix: "C89", color: "black" },
      "Closed":                  { eco: "C84", prefix: "C84", color: "white" },
      "Exchange Variation":      { eco: "C68", prefix: "C68", color: "white" },
    },
    "Italian Game": {
      "Italian (General)":       { eco: "C50", prefix: "C5",  color: "white" },
      "Giuoco Piano":            { eco: "C53", prefix: "C53", color: "white" },
      "Evans Gambit":            { eco: "C51", prefix: "C51", color: "white" },
      "Two Knights":             { eco: "C55", prefix: "C55", color: "black" },
    },
    "Pirc / Modern": {
      "Pirc Defense":            { eco: "B07", prefix: "B07", color: "black" },
      "Modern Defense":          { eco: "B06", prefix: "B06", color: "black" },
    },
    "Scandinavian": {
      "Scandinavian (General)":  { eco: "B01", prefix: "B01", color: "black" },
    },
    "King's Gambit": {
      "King's Gambit (General)": { eco: "C30", prefix: "C3",  color: "white" },
      "King's Gambit Accepted":  { eco: "C34", prefix: "C34", color: "black" },
      "King's Gambit Declined":  { eco: "C30", prefix: "C30", color: "black" },
    },
    "Alekhine's Defense": {
      "Alekhine (General)":      { eco: "B02", prefix: "B02", color: "black" },
    },
  },
  "d4 Openings": {
    "Queen's Gambit": {
      "QGD (General)":           { eco: "D30", prefix: "D3",  color: "white" },
      "Queen's Gambit Accepted": { eco: "D20", prefix: "D2",  color: "black" },
      "Orthodox Defense":        { eco: "D60", prefix: "D6",  color: "black" },
      "Tarrasch Defense":        { eco: "D32", prefix: "D32", color: "black" },
      "Exchange Variation":      { eco: "D35", prefix: "D35", color: "white" },
      "Semi-Slav":               { eco: "D43", prefix: "D43", color: "black" },
      "Slav Defense":            { eco: "D10", prefix: "D1",  color: "black" },
    },
    "King's Indian": {
      "King's Indian (General)": { eco: "E60", prefix: "E6",  color: "black" },
      "Classical Variation":     { eco: "E91", prefix: "E91", color: "black" },
      "Sämisch":                 { eco: "E80", prefix: "E8",  color: "black" },
      "Four Pawns Attack":       { eco: "E76", prefix: "E76", color: "black" },
      "Averbakh":                { eco: "E73", prefix: "E73", color: "black" },
    },
    "Nimzo-Indian": {
      "Nimzo-Indian (General)":  { eco: "E20", prefix: "E2",  color: "black" },
      "Classical":               { eco: "E32", prefix: "E32", color: "black" },
      "Rubinstein":              { eco: "E40", prefix: "E4",  color: "black" },
    },
    "Queen's Indian": {
      "Queen's Indian (General)":{ eco: "E12", prefix: "E12", color: "black" },
      "Petrosian System":        { eco: "E12", prefix: "E12", color: "black" },
    },
    "Grünfeld Defense": {
      "Grünfeld (General)":      { eco: "D80", prefix: "D8",  color: "black" },
      "Exchange Variation":      { eco: "D85", prefix: "D85", color: "black" },
      "Russian System":          { eco: "D97", prefix: "D97", color: "black" },
    },
    "Benoni": {
      "Modern Benoni":           { eco: "A60", prefix: "A6",  color: "black" },
      "Old Benoni":              { eco: "A43", prefix: "A43", color: "black" },
    },
    "Dutch Defense": {
      "Dutch (General)":         { eco: "A80", prefix: "A8",  color: "black" },
      "Leningrad Dutch":         { eco: "A87", prefix: "A87", color: "black" },
      "Stonewall Dutch":         { eco: "A90", prefix: "A9",  color: "black" },
    },
    "London System": {
      "London System":           { eco: "D02", prefix: "D02", color: "white" },
    },
    "Torre / Colle": {
      "Torre Attack":            { eco: "D03", prefix: "D03", color: "white" },
      "Colle System":            { eco: "D04", prefix: "D04", color: "white" },
    },
  },
  "Other First Moves": {
    "English Opening": {
      "English (General)":       { eco: "A10", prefix: "A1",  color: "white" },
      "Symmetrical":             { eco: "A30", prefix: "A3",  color: "white" },
      "Reversed Sicilian":       { eco: "A20", prefix: "A2",  color: "white" },
    },
    "Réti / KIA": {
      "Réti Opening":            { eco: "A04", prefix: "A04", color: "white" },
      "King's Indian Attack":    { eco: "A07", prefix: "A07", color: "white" },
    },
    "Bird's Opening": {
      "Bird's Opening":          { eco: "A02", prefix: "A02", color: "white" },
    },
    "Larsen's Opening": {
      "Larsen's (1.b3)":         { eco: "A01", prefix: "A01", color: "white" },
    },
  },
};

// Flat lookup by display name for save/load and loyalty matching
const ECO_PRESETS = (() => {
  const flat = {};
  for (const family of Object.values(ECO_LIBRARY)) {
    for (const variations of Object.values(family)) {
      for (const [name, data] of Object.entries(variations)) {
        flat[name] = data;
      }
    }
  }
  return flat;
})();

// Fetch from opening explorer.
// Tries the masters DB via our server-side proxy first (no CORS issues),
// falls back to the Lichess games DB if masters returns no moves.
// Returns { moves: [{uci, white, draws, black}], opening: {eco, name} } or null.
// The rating the Main Line book asks the Lichess database for: the bot's own —
// the Elometer or Flounder dial, or for a blend the slot-weighted mean, which is
// the rating the blend plays at on average.
function botBookRatingElo() {
  try {
    if (typeof botTab !== 'undefined' && botTab === 'hybrid' &&
        typeof botHybridSlots !== 'undefined') {
      const slots = botHybridSlots.filter(s => s.weight > 0);
      const tot = slots.reduce((a, s) => a + s.weight, 0);
      if (tot > 0) return Math.round(slots.reduce((a, s) => a + s.weight * (s.elo || 1500), 0) / tot);
    }
    return (typeof botEffectiveElo === 'function') ? botEffectiveElo() : 1500;
  } catch (e) { return 1500; }
}

// Honours the Opening Behavior section's Main Line settings: which database
// (Masters, or Lichess games at the bot's rating), and Modern (2020+ only).
//
// Both used to be stored and never read. Every lookup asked Masters first with
// no date filter and fell back to Lichess at a fixed 1200–1800 band, whatever
// the two buttons said. The proxy already accepted `since` on both routes.
const EXPLORER_START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

// The Chess960 book (Opening Behavior's Chess960 row): 'off' | 'top' | 'sample',
// or 'off' in a standard game. See botOpeningConfig.book960. A Lichess
// opponent's "book" (botChatBook) decides instead where the bot takes it: on is
// the most common move, which stays in book longest.
function botBook960Mode() {
  if (typeof chess960 === 'undefined' || !chess960) return 'off';
  if (typeof botChatBook !== 'undefined' && botChatBook != null) return botChatBook ? 'top' : 'off';
  const m = (typeof botOpeningConfig !== 'undefined' && botOpeningConfig) ? botOpeningConfig.book960 : null;
  return (m === 'top' || m === 'sample') ? m : 'off';
}

// In a Chess960 game the book is Lichess's 960 games from this game's start
// position, at the bot's rating: Masters holds no 960 games, and Modern (2020+)
// is left out, as 960 has too few games to cut by date. The rating asked for
// follows the Main Line's Database all the same: its custom band (source
// 'band', ratingFrom / ratingTo, see lcRatingBandParam) where that is chosen,
// else the engine's group, as Masters holds no 960 games.
//
// A standard game's book asked for in a Lichess chat (botChatBookStandard) is
// the Lichess explorer too, all years, whatever the Main Line was built with;
// at the custom band where that is the Database.
function _openingBookQuery() {
  const cfgBook = (typeof botOpeningConfig !== 'undefined' && botOpeningConfig) || {};
  const is960 = typeof chess960 !== 'undefined' && !!chess960;
  const chat = typeof botChatBookStandard === 'function' && botChatBookStandard();
  const band = cfgBook.source === 'band';
  // A 960 game with its own band set uses it, whatever the Database is.
  const own960 = is960 && (cfgBook.ratingFrom960 != null || cfgBook.ratingTo960 != null);
  return {
    src:     (is960 || chat || band || cfgBook.source === 'lichess') ? 'lichess' : 'masters',
    since:   (is960 || chat) ? null : (cfgBook.since || null),   // 'YYYY-MM'
    ratings: own960 ? lcRatingBandParam(botBookRatingElo(), cfgBook.ratingFrom960, cfgBook.ratingTo960)
           : band ? lcRatingBandParam(botBookRatingElo(), cfgBook.ratingFrom, cfgBook.ratingTo)
                  : lcRatingParam(botBookRatingElo()),
    minGames: bookMinGames(),
    startFen: _gameStartFen || EXPLORER_START_FEN,
    variant: is960 ? 'chess960' : 'standard',
  };
}
// The cache is keyed by everything that changes the answer, not just the moves.
// Anything else reading it (the surprise check in botPostMoveHook) must build
// its key here too, or it will miss every time.
function openingCacheKey(moveHistory) {
  const q = _openingBookQuery();
  return [q.variant, q.src, q.since || '', q.ratings, q.minGames, q.startFen, moveHistory.join(',')].join('|');
}

async function openingExplorerFetch(moveHistory) {
  // A Chess960 game asks the 960 database, and only while its book is on. The
  // engine's own book (maiaGetMoveProbs) stays standard-only.
  const _is960 = typeof chess960 !== 'undefined' && !!chess960;
  if (_is960 && botBook960Mode() === 'off') return null;
  const { src, since, ratings, minGames, startFen } = _openingBookQuery();
  const cacheKey = openingCacheKey(moveHistory);
  if (_openingCache.has(cacheKey)) return _openingCache.get(cacheKey);

  // The moves played, from where this game began. The explorer reads `play` from
  // `fen`. This used to send `play` alone, which is wrong twice: at the start of
  // a game there is nothing to send and the proxy refuses the request, so a bot
  // playing White lost its Main Line before its first move; and in a game begun
  // from "Play from here" the moves were looked up from the standard position.
  const where = 'fen=' + encodeURIComponent(startFen) +
                '&play=' + encodeURIComponent(moveHistory.join(','));

  async function fetchMasters() {
    // Masters dates are whole YEARS (see the /api/masters route).
    const url = '/api/masters?' + where + '&moves=10' +
                (since ? '&since=' + since.slice(0, 4) : '');
    const resp = await bookFetch(url);
    if (!resp.ok) throw new Error('masters proxy ' + resp.status);
    return resp.json();
  }

  async function fetchLichess() {
    // Proxied, never called direct — see the /api/lichess route in server.js.
    // 960 asks for the proxy's most moves (20), as a sampled book can play any
    // of them and the distribution is drawn over what comes back; so does a
    // standard book sampled for a Lichess chat.
    const wide = _is960 || (typeof botChatBookStandard === 'function' && botChatBookStandard());
    const url = '/api/lichess?' + (_is960 ? 'variant=chess960&' : '') + where +
                '&speeds=blitz,rapid,classical&ratings=' + encodeURIComponent(ratings) +
                '&moves=' + (wide ? 20 : 10) + (since ? '&since=' + since : '');
    const resp = await bookFetch(url);
    if (!resp.ok) throw new Error('lichess explorer ' + resp.status);
    return resp.json();
  }

  try {
    // Masters: try it first and fall back to Lichess when it is too thin or
    // unavailable (master games run out a few moves in). Lichess: ask it only.
    const enough = d => !!d && explorerGameCount(d.moves) >= minGames;
    let data = null, db = 'masters';
    if (src === 'masters') {
      try {
        data = await fetchMasters();
      } catch(e) {
        console.warn('Masters proxy unavailable, falling back to Lichess DB:', e.message);
      }
    }
    if (!enough(data)) {
      data = await fetchLichess();
      db = 'lichess';
    }
    if (!enough(data)) {
      _openingCache.set(cacheKey, null);
      return null;
    }
    data.moves.sort((a, b) =>
      (b.white + b.draws + b.black) - (a.white + a.draws + a.black)
    );
    data.moves.forEach(m => { m.uci = explorerMoveUci(m); });
    data.db = db;   // game counts only compare within one database (botNoteBookReply)
    _openingCache.set(cacheKey, data);
    return data;
  } catch(e) {
    console.warn('Opening explorer fetch failed:', e);
    _openingCache.set(cacheKey, null);
    return null;
  }
}

// The Main Line's move — called from botMakeMove() while mainLineActive.
// Returns the most-played move here as UCI, or null past the depth or off book.
//
// This used to branch on botOpeningMode, with a second, explorer-scored way to
// play a repertoire. botMakeMove only ever called it in Main Line mode, so that
// branch never ran; the repertoire is the ECO-table stage in botMakeMove.
async function botGetOpeningMove(moveHistory) {
  const mode960 = botBook960Mode();
  // The depth is in MOVES, as the builder labels it ("Until move 20") and as a
  // player means it; moveHistory counts plies, both sides. This used to compare
  // the two directly, so a book set to 20 moves left after 10.
  //
  // The Chess960 book has no depth of its own: its row shows only Min games, and
  // 960 data runs out at that long before any depth would bite.
  const maxDepth = (botOpeningConfig.maxBookDepth || 20) * 2;
  if (mode960 === 'off' && moveHistory.length >= maxDepth) return null;

  const data = await openingExplorerFetch(moveHistory);
  if (!data || !data.moves || !data.moves.length) return null;
  // Chess960 "Follow the distribution", or a standard book asked for in a
  // Lichess chat: each move in proportion to its games.
  if (mode960 === 'sample' || (typeof botChatBookStandard === 'function' && botChatBookStandard())) {
    return bookSampleMove(data.moves).uci;
  }
  return data.moves[0].uci;   // highest game count (openingExplorerFetch sorts)
}

// One move drawn in proportion to its games (temperature 1). `rand` is for tests.
function bookSampleMove(moves, rand) {
  const total = explorerGameCount(moves);
  let r = (rand != null ? rand : Math.random()) * total;
  for (const m of moves) {
    r -= m.white + m.draws + m.black;
    if (r < 0) return m;
  }
  return moves[moves.length - 1];
}

// Update botStatus while in opening
function botOpeningStatusText(data) {
  if (!data || !data.opening) return '📖 Book';
  return '📖 Book: ' + data.opening.name + ' (' + data.opening.eco + ') — move ' + (botMoveHistory.length + 1);
}

// ── Temperature sampling ─────────────────────────────────────────────────────
// ── Time pressure curve evaluator ────────────────────────────────────────────
// ctrlPts: [{x,y}] where x = think-time per move (s), y = ELO or confidence %.
// Interpolates linearly in log-x space (matching the panel's log-time axis).
// Returns null if ctrlPts is empty or has fewer than 2 points.
