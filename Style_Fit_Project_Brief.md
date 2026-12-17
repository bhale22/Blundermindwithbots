# Blundermind — Style Fit
*Project brief: fitting a bot's controls to a player's own Lichess games*

Status: proposal · Date: 2026-12-17 · Branch: `claude/pensive-volta-ydfc85` · Scope: design only, nothing built

**Evidence tags used throughout.** **[code]** read directly in this repo. **[inferred]** follows from code or formulas but has not been run or measured. **[unverified]** an assumption about something outside the repo, or a number nobody has measured. Nothing in this brief has been executed; `lichess.org` was not reachable from the authoring environment.

---

## 1. Summary

A player enters a Lichess username. The page fetches their games, replays every move through the same engine components the bots use, and answers one question per move: *given the position, which of the bot's controls would have pushed toward the move this person actually played, compared with what a typical player at their rating would do?* It then finds the smallest set of control settings that explains their play better than a typical player does, reports each setting with an honest confidence label, and offers the result as a bot configuration they can play against.

The fit is a **conditional logit with Maia's move probabilities as one feature**. This is not an analogy. The smooth core of the engine's move selection, `w = p · exp(Σ θ·signal)` followed by temperature sampling, is exactly that model with the coefficients set by hand. The non-smooth stages around it are listed in §4.1. Fitting it to observed moves is a convex problem, and the engine's own signal functions supply the features, so the fitter and the bot cannot disagree about what a control means.

Three design choices carry the project:

1. **Excess over the plausible alternatives, not "did the control favor the move played."** A control's signal is compared against the Maia-weighted average signal over the moves a typical player would consider. Otherwise controls that favor popular moves would show up for everyone.
2. **Greedy forward selection with a held-out stopping rule.** Add the control with the strongest evidence, set its value, recompute the baseline with it included, and repeat. Stop when held-out likelihood stops improving. The default expected result for many players is "no distinctive style beyond their rating," and the system must be able to say so.
3. **Observable behaviors are measured, not inferred.** Rating, think time, scramble behavior and openings come straight from the game record and are fitted separately from the move-choice controls.

The main open design issue is **budget coupling** (§4.10): in the engine, total push strength and the centipawn quality ceiling are the same number, which probably makes a fitted bot play more cleanly than the person it is fitted to.

---

## 2. Goals and non-goals

**Goals**

- From one username, produce (a) a plain-language style report with per-finding confidence, and (b) a loadable bot configuration (the existing `blundermind_bot_*.json` format).
- Report only what the data supports. Every finding carries an effect size, an interval or confidence label, and the number of positions that could have shown it.
- Keep all fitting on the player's device.
- Fit scramble play (low-clock moves) as its own analysis.

**Non-goals**

- Not a rating estimator, cheating detector, or accuracy report. Lichess already provides those.
- Not a replacement for per-user fine-tuned models (the research line starting with McIlroy-Young et al.'s individual-Maia work; citation from memory, **[unverified]**). Those predict a person better but cannot be expressed as sliders, which defeats the interpretable-controls premise of the product.
- Not a classifier that assigns a preset personality. Presets are used only as a way of *describing* a fitted result.

**Product fork that must be decided first.** A bot that matches a player plays that player's own habits. That is a good "play yourself" feature and a poor training opponent, because the product's thesis is that a bot's mistakes should teach. A trainer would choose the *complement* of the fitted style. The fit is the same either way; the output framing, copy and UI differ. See §10.

---

## 3. What the repo already provides

| Need | Existing piece | Status |
|---|---|---|
| Human-move prior | Maia3 int8 ONNX (23 MB) in a worker. Inference takes `tokens`, `eloSelfs`, `eloOppos`, `batchSize`. `maia3GetMoveProbs(fen, elo)` in `src/40-engines.js` | **[code]** |
| Per-move control signals | `applyMoveAttractors` in `src/50-bot-engine.js`; each control adds `v · scale · S_k(move)` to `logBoost`; `S_k` is a `tanh` of a before/after board delta | **[code]** |
| Context gating | Rules with `phase`, `result`, `pressure` conditions; prefixes `trait:`, `piece:`, `strength:` (`cpBudget`, `maiaTemp`, `conviction`, `hardFloor`); narrowest rule wins (`botRuleWinners`) | **[code]** |
| Phase label | `_botGamePhase()` / `botPhaseOfPositions`: history-aware (a position that ever met a middlegame or endgame threshold keeps that phase) | **[code]** |
| Result label | `_ccResultMatch`: winning > +50 cp, losing < −50 cp, equal in between; eval from `sfGetComplexity(fen)` (depth-12 probe) | **[code]** |
| Scramble label | `_ccUnderPressure(clockMs)`: true when the clock is under 30 s **or** under 15% of the starting clock | **[code]** |
| Stockfish probes | `sfGetComplexity` (eval + complexity), `sfEvalMoves(fen, moves, depth)` (MultiPV over a move list) | **[code]** |
| Bot config format | `botCollectConfig` / `botSaveConfig`; `personality` block holds `attractorValues`, `pieceValues`, `cpBudget`, `hardFloorCp`, `customControls`, `maiaTempValue`, `convictionPct`, `minProbPct` | **[code]** |
| Opening table | `data/eco.tsv`, 3,704 lines; repertoire builder with per-colour opening lists and percentages | **[code]** |
| Clock handling | Premove = clock unchanged: `clocks[i-2] − clocks[i] + increment == 0` (centiseconds); ≈12% of moves in 1+0 games. `tools/premove-puzzles/` | **[code]** |
| Headless test pattern | `scripts/measure-attractor-realisation.mjs`: Playwright drives the page against the dev server on :3100 | **[code]** |

**Missing:** Lichess-by-username import; clock parsing (the PGN loader strips move numbers only and does not read `%clk`); a per-control signal-extraction entry point; the fitter; the report UI.

**Correction to earlier discussion.** An earlier draft assumed the fitter had to apply an `ATTRACTOR_REALISATION` multiplier. That name appears only in a comment in `scripts/measure-attractor-realisation.mjs`. It is not defined anywhere in `src/`, and `git log -S` finds no history for it in `src/50-bot-engine.js`. Because features are taken from the engine's own code (§4.4) the fit needs no separate correction. Whether a slider value delivers what its label says is a property of the engine, and is tested in V3.

---

## 4. The model

### 4.1 What the engine does (forward model) **[code]**

For each candidate move `m` with Maia probability `p_m`:

```
logBoost(m) = Σ_k  v_k · scale · S_k(m)
w_m         = p_m · exp(logBoost(m))
scale       = B / (150 · Σ|v|)           B = CP Budget (0–300)
P(m)        ∝ w_m ^ (1/T)                on the sampled share of moves
              plays argmax(w) outright   on the Conviction share
```

- `Σ|v|` runs over the 13 move-scoring trait sliders, the 6 piece sliders and any active custom controls. Four traits never score moves and are excluded from the sum: `hustle`, `luck`, `pressure`, `compwin`.
- `S_k` uses phase-scaled divisors (`kf = k · phase`, with `phase = clamp(material / 78, 0.35, 1)`), so a control means the same thing in a middlegame and an endgame.
- Three traits (`complexity`, `entropy`, `sharpness`) are scored **against the mean of the candidate set**, so their signal depends on which candidates are in the set.
- Stages that are *not* smooth in the sliders: the min-probability floor and distribution window, the CP-budget acceptance probe (Stage 8), the degradation guard, the hard-floor backstop and the Conviction argmax.

### 4.2 The fitted model

Let `C_i` be the candidate set at position `i`, `s_k(m)` the engine's signal for control `k`, and `ln p_m` the Maia log-probability. Fit

```
score(m)   = α · ln p_m + Σ_k β_k · s_k(m)
P_i(m)     = exp(score(m)) / Σ_{m' in C_i} exp(score(m'))
```

and recover the engine's parameters as `T = 1/α` and `θ_k = β_k / α`. This follows from `P ∝ (p·exp(θ·s))^(1/T)` **[derivation]**. Temperature is therefore a coefficient on the same Maia feature, not a separate procedure. The log-likelihood is concave in `(α, β)`.

Conviction is fixed at 0 in the fit and set to a low value on output; a human is a sampler, and the engine's 100% default for personality bots would make the clone deterministic. An optional one-dimensional profile over the Conviction share is deferred (it is only weakly separable from `T`; **[inferred]**).

### 4.3 Baseline: what "typical" means

- Maia3 is queried with `elo_self = elo_oppo =` the player's Lichess rating **for that speed class**. This is exactly what `maia3GetMoveProbs` does today. Using the true opponent rating would give a sharper human baseline, but the bot cannot use it, so sliders fitted against it would compensate for information the bot does not have. Opponent rating is kept as a sensitivity check only.
- Every finding therefore means *different from a typical player at your rating, according to Maia at that label*. A 1200 who captures as often as other 1200s shows Attacker ≈ 0. This is intended and must be stated in the report.
- **Caveat [code]:** `scripts/check-maia-elo-conditioning.mjs` records three bracket pairs where Maia's rating labels behaved as if compressed or inverted (700 v 900, 1900 v 2100, 2300 v 2500). The fit is internally consistent with the bot at any rating, but "typical player" is a weaker reading at the extremes.
- Maia3's inputs are a board encoding and two ratings; it has no clock input **[code]**. It cannot know about time pressure, which is why scramble moves are fitted separately (§4.8).
- A diagnostic profile over the Elo grid (600–2600, `α = 1`) reports the *effective* Maia Elo of the player's moves. It is shown, not used by default, because Elo and temperature are partly confounded (a lower Elo and a higher temperature both flatten the distribution; **[inferred]**).

### 4.4 Candidate set and features

**Candidate set.** `C_i` = moves with Maia probability ≥ a floor `f` (default 2%), plus the played move even if it is below the floor, renormalised. Sensitivity runs at `f` ∈ {1%, 2%, 5%}. A bot config that stores no floor loads with 5% (`src/60-bot-ui.js`). The centered traits depend on the candidate set, so the fit-time floor should equal the bot's configured floor.

*Why not just the top move and the played move.* Typical players deviate from Maia's top move roughly half the time (from memory, **[unverified]**), and those deviations are not signal-neutral, so the sign of `s(played) − s(top)` cannot be read without a reference value. It also discards the positions where the played move *is* the top move, which is where "declined the alternative" shows up (the Peacemaker signature). The plausible set restores both at a cost of a handful of simulated boards per position rather than about 35 **[inferred]**; typical candidate counts have not been measured. The engine's entropy is in bits (`positionEntropy` uses `log2`), and its think-time thresholds (blink below 0.5, complexity normalised at 4) imply roughly 1 to 16 effective moves.

**Features.** All taken from the engine, not re-implemented.

| Tier | Features | Needs |
|---|---|---|
| A: board only | `spacecadet`, `fortkx`, `gambito`, `trade`, `structure`, `attacker`, `tension`, `grabber`, `kingsafety`, `prophylaxis` (10) and six piece indicators | Position and move only |
| B: probe | `complexity` (Stockfish MultiPV volatility), `entropy`, `sharpness` (Maia child-position probes) | A Stockfish or extra Maia call per position |
| C: discovery | 29 custom-control metrics (`givesCheck`, `rooksSeventh`, `bishopPair`, `outpost`, `centralization`, …) | Position and move only; raises the multiple-comparison burden |
| Not move-scoring | `hustle`, `luck`, `pressure`, `compwin` | Fitted from time and quality (§4.9), not here |

Piece indicators sum to 1 for every move, so only their differences are identified; one is dropped as the reference.

**Extraction without touching the engine (prototype).** Run in the page: set the board and the mover's colour, put one control at `v = 1` and the budget at 150 (so `scale = 1`), call `applyMoveAttractors(candidates, {rawWeights: true})`, and read `S_k = ln(result[m] / prob[m])`. If the function returns weights normalised within the position, the difference is a per-position constant that cancels in the softmax. This must be confirmed in V1. A later refactor splits the function into `moveSignals()` plus a combiner so the two cannot diverge; the regression test is that `Σ θ_k s_k` reproduces the engine's `logBoost` to numerical tolerance.

### 4.5 Data hygiene

- Standard variant, rated, speed class fitted separately; default to the class with the most games. Chess960 excluded (separate Maia model, unmeasured).
- Exclude moves still inside the opening book (positions matching an ECO line, up to `maxBookDepth`): in the bot, the book plays them before any personality stage runs. They feed the repertoire module instead (§4.9).
- Positions with one plausible candidate carry no information and drop out automatically (zero variance).
- Tag, do not drop: premoves, scramble moves, game phase, eval state.
- Provisional minimums, **to be replaced by the power analysis in V3 [unverified]**: ≥ 40 games and ≥ 1,500 usable positions for the base fit; ≥ 300 positions in any context cell; ≥ 150 scramble moves for the scramble module.

### 4.6 Fitting procedure: greedy forward selection

This is forward stagewise selection by score test. The lasso path behaves similarly in practice (**[inferred]**); greedy is chosen because it is simpler to build, gives an explanation order ("your strongest habit first"), and has an explicit stopping rule.

```
0. Fit α alone (Maia + temperature).  Active set A = {}.
1. For each candidate feature j not in A, with the current model P_i:
       U_gj = Σ over positions i in game g of [ s_ij(played_i) − E_{P_i}( s_ij ) ]
       z_j  = (Σ_g U_gj) / sqrt( Σ_g U_gj² )
2. j* = argmax |z_j|.  If |z_j*| < z_crit, stop.
3. Add j* to A.  Re-optimise α and all β in A jointly (Newton; A stays small).
4. Compute the out-of-fold log-likelihood gain by game-level K-fold (K = 5).
   If the gain is not positive beyond one standard error, undo step 3 and stop.
5. Go to 1.
```

Details that make it work:

- **Rank by z, not by raw excess.** A control with a large average excess but large position-to-position spread is a loose fit. `z` is the standard score-test statistic and is computed for every feature in one pass over cached data. Only the winner is optimised.
- **Cluster-robust variance.** Positions in one game are not independent (tilt, one bad stretch). Summing scores within a game and taking the variance across games is a standard robust estimate. All intervals and bootstrap resamples are at the game level.
- **Update the baseline after every addition.** Recomputing excess against `Maia × exp(β·s)` with the chosen controls included is what prevents correlated controls from being double counted. Comparing against plain Maia in every round would reproduce the double count.
- **Multiple comparisons.** With K independent candidates, the chance that at least one exceeds |z| > 2 by luck is `1 − 0.9545^K`, which is about 73% for K = 28 and higher for the 48-feature universe. `z_crit` is therefore calibrated by simulation: draw played moves from the current model, recompute `max |z|` over the remaining candidates, repeat about 500 times, and take the 95th percentile. A fixed cut such as 3.5 is only a rule of thumb.
- **Stability.** Bootstrap over games (about 200). Report each control's selection frequency. If two controls alternate (typically Attacker / Trade / Tension, or Space / Structure), report them as one cluster, not a ranking.
- **Opportunity count.** Beside each estimate, show how many positions offered a meaningful choice on that feature (signal spread above a small ε). Information per position is the variance of the signal across plausible moves, so rarely-relevant controls (Gambito, King Safety in endgames) will usually come back "can't tell." This is expected, not a defect.

### 4.7 Context-dependent settings

The engine can already gate a rule by `phase` (opening / middlegame / endgame), `result` (winning / losing / equal), and `pressure` (self / opp / either under the clock condition above). Context cells are therefore fitted as **deviations from the global fit** and emitted as ordinary rules.

- Labels come from the engine's own functions so fit and bot agree on the cells: `_botGamePhase` logic replayed along each game (history-aware), `sfGetComplexity(fen).eval` at the same depth for result, `_ccUnderPressure` for the clock.
- Up to 3 × 3 × 2 cells, each with a fraction of the data, so deviations are shrunk toward the global value and kept only if they hold out of fold. Otherwise the output would contain claims like "Fort Knox when losing in the endgame" from 40 positions.
- Narrowest rule wins in the engine, so a more specific cell overrides the global setting for exactly the positions it describes.
- Result labels need a Stockfish probe per position and are the main compute cost, so this stage is optional and progressive (§7).

### 4.8 Scramble module

Time scrambles are fitted separately for two reasons. Low-clock noise would otherwise be absorbed into temperature or the Luck window. And habits formed under time pressure may not be ones the player recognises, so they are worth reporting for their own sake. That second point is a hypothesis; the module can test it by comparing each player's quality in scrambles against the rest of their games.

**Definition.** The engine's own: clock under 30 s, or under 15% of the starting clock **[code]**. Using it keeps the module consistent with `pressure` rules.

**Outputs**

1. **Quality against time.** Effective Maia Elo by time-spent bin (profile likelihood per bin, with intervals). This seeds Curve A (Elo against think time) directly. Curve A and the temperature boost both flatten play under pressure and are only weakly separable, so only the effective-Elo curve is fitted and the boost mode is left at its default (**[inferred]**).
2. **Premove rate.** Moves whose clock reading did not change (the repo's own detection rule), mapped to the premove settings (`rate`, `onlyLowClock`, clock thresholds).
3. **Habit features**, estimated on scramble moves only, with the baseline being Maia at the effective Elo of that time bin, using the same greedy machinery:
   - capture, recapture (capture on the square of the opponent's last capture), check, king move;
   - same piece as the previous move, return to the previous square, pawn push;
   - plus the Tier A controls that are meaningful here (Trade, Attacker, piece sliders).

Some habit features map onto existing controls. The rest (recapture reflex, same-piece repetition, shuffling) have no control. They are reported as findings the bot cannot express, which doubles as a list of candidate new controls.

Expect wide intervals: scramble positions are a minority of most games, and increment time controls may have almost none.

### 4.9 Controls that are observed, not inferred

| Control | Method | Notes |
|---|---|---|
| Elo | Lichess rating for the speed class | Pinned; effective Elo shown as a diagnostic |
| Temperature | `T = 1/α` from §4.2 | Global, then per context cell via `strength:maiaTemp` rules |
| Pace / think time | Time spent per move: `prev_clock + increment − clock` (centiseconds). Regress `log(time)` on engine entropy, phase and clock fraction | `Pace` mode uses `baseSec = 300/pace` and a fixed entropy slope (`1 + 0.35·H`, capped at 2.5); choose `Complexity` mode (base, min, max multipliers) if cross-validated error is lower. Use the engine's own entropy function so units match |
| Hustle / Overthinker | **Not fitted separately.** It multiplies think time by `(1 − 0.15·v)`, which is indistinguishable from `Pace` for one player, and degradation is driven by actual think time either way | **[inferred]** from the think-time brief; leave at 0 |
| Blink | Share of moves under ~0.5 s where engine entropy is below 0.5 | Binary flag |
| Reconsideration | Share of moves with time > 2× the predicted value | Binary flag; the engine's rate is a fixed 15% |
| Clock mirroring | Speed-up when the opponent is under 60% of the player's clock | Binary flag |
| Time-pressure quality | §4.8 effective-Elo curve | Seeds Curve A |
| Luck / Bad Day | **Not fitted.** A preference for lower-ranked moves is not separable from temperature and Elo | **[inferred]** |
| Front-runner (`compwin`) | Per-result temperature, via `strength:maiaTemp` rules | Covered by §4.7 |
| Openings | Count ECO codes by colour from `opening=true`; map to the repertoire builder's per-opening percentages | Entry shape in `botOpeningConfig.white/black` to be confirmed at implementation |

### 4.10 Mapping the fit to a bot configuration, and the budget coupling

Given selected effective weights `θ_k`:

```
sliders:   v_k = 5 · θ_k / max|θ|       (range −5…+5)
budget:    B   = 150 · Σ|θ_k|           (range 0…300, so Σ|θ| ≤ 2)
```

This is forced by the engine: `scale = B / (150 · Σ|v|)` and `θ_k = v_k · scale` give `Σ|θ_k| = B / 150` identically. The individual sliders fix the *shape*; the budget fixes the *total push*.

**Budget coupling [inferred from the formulas as read; not run].** B is also the Stage 8 ceiling: a personality pick that differs from Maia's top move is accepted only if it loses no more than B centipawns against that move. A weak fitted style (say `Σ|θ| = 0.3`) means B = 45 cp. The engine's own recommendation for a 1200-rated bot is about 100 cp (`(2700 − ELO)/15`). So a fitted bot probably rejects deviations that cost 50–100 cp, which humans of that rating play routinely, and plays **cleaner than the person it was fitted to**.

Options, to be chosen after V6 shows how large the gap is:

1. **Accept and disclose.** The clone reproduces *style* at its own accuracy ceiling.
2. **Engine change that decouples push from ceiling** (for example a separate ceiling rule). Highest fidelity, touches core selection, needs the existing regression tests and the realisation measurement re-run.
3. **Dead-weight sliders** (controls that rarely fire, such as Gambito after the opening, raise B without raising effective push). Works with no engine change but is a hack and makes the exported bot hard to read. Not recommended.

If the fit selects nothing, the output is plain Maia at the player's Elo and fitted temperature, with no personality stage and so no Stage 8.

---

## 5. Outputs

**Report (for the player).** Plain language, with these sections:

1. *Overall:* rating, effective Maia Elo, and whether the moves are distinguishable from a typical player at that rating. "No distinctive style" is a first-class result.
2. *Habits:* each selected control with an effect size in behavioral terms (for example, "when a plausible capture was available you took it in 71% of positions; players at your rating average 58%"), a confidence label (**Strong** / **Probable** / **Unclear**), and the opportunity count. Clusters shown as clusters.
3. *Under the clock:* the §4.8 outputs.
4. *Context:* deviations that survived held-out testing.
5. *Per-move view* (optional): each move annotated with which controls favored or opposed it, from the same cached numbers. Likely the most useful part for clients who need plainer explanations.

**Bot configuration.** A standard `blundermind_bot_*.json`: `attractorValues`, `pieceValues`, `cpBudget`, `hardFloorCp`, `customControls` (context rules), `maiaTempValue`, `convictionPct` (low), `minProbPct`, timing and premove settings, opening repertoire. Reuses the existing share-link and load paths.

Preset names, if used at all, appear only as a *description* ("closest to Coffeehouse Hustler, with these differences"), never as the fit.

---

## 6. Validation and acceptance criteria

| # | Test | Pass condition |
|---|---|---|
| V1 | **Equivalence.** Extracted features recombine to the engine's `logBoost` on a position set covering every control | Agreement to numerical tolerance; the per-position-constant question in §4.4 resolved |
| V2 | **Null.** Games sampled from plain Maia at a fixed rating, no personality | The fitter returns "no distinctive style" in ≥ 95% of runs |
| V3 | **Parameter recovery.** Self-play of bots with 1–3 known controls at known Budget, enough games per run; then fit | Truth is in the selected set, sign correct, `θ` within tolerance. Output a **power curve** (detectable `θ` against number of games), which also sets the §4.5 minimums |
| V4 | **Held-out likelihood.** Per-move log-likelihood against the plain-Maia baseline on games not used to fit | Positive gain for any reported style |
| V5 | **Stability.** Game-level bootstrap | Selection frequency reported; unstable pairs merged into clusters |
| V6 | **Round trip.** Play the fitted bot over the player's held-out positions | Match the player on per-control selection rates and on the distribution of centipawn loss against Maia's top move. This is the test that sizes the §4.10 coupling gap |
| V7 | **Pilot.** The owner's own account plus 2–3 volunteers | Report reads as accurate to the player. Weak evidence by itself (self-recognition is easy to produce with vague text), so it is last and does not substitute for V2–V6 |

V3 and V6 use games produced through the real pipeline, including Stage 8, so the non-smooth stages are exercised even though the fit ignores them.

---

## 7. Architecture, performance and privacy

**Where it runs.** In the player's browser, in the same page as the engines (Maia worker, Stockfish worker, the bot code). Nothing about the games is uploaded. Results cached locally (IndexedDB) per game id so a second visit is incremental, with a visible delete control.

**Fetch.** `GET /api/games/user/{name}` as NDJSON with `rated`, `perfType`, `max`, `moves`, `clocks`, `opening`, and `evals` off. **[unverified]:** parameter names are from memory, and `tools/premove-puzzles/fetch_games.py` states the per-user export returns 404 to anonymous requests, which conflicts with my recollection of the API documentation. This must be tested first. If anonymous access is refused, the alternative is Lichess OAuth (PKCE), a much heavier user flow. Clocks in the API export are centisecond; the monthly database has whole seconds only.

**Compute (not measured; first benchmark task).**

- One Maia inference per position; positions can be batched (the worker already takes `batchSize`).
- Signals: a simulated board and attack map per candidate per control. Cheap relative to inference.
- Stockfish is needed only for result labels (§4.7), centipawn-loss calibration (V6) and the probe traits. The base fit (Maia plus Tier A signals) needs none, so the pipeline is **progressive**: base fit first, then contexts, then probe traits, each stage optional and cancellable, with a position cap and sampling for large histories.
- A 23 MB model must be present in the browser; the page already has a download path (`maiaDownloadModel`).

**Privacy and store policy [code].** `privacy.html` currently says the app "never contacts Lichess directly" (the server makes the explorer requests on the player's behalf) and that "nothing that identifies you is attached." A Lichess username is an identifier, so this feature changes both statements, and the Google Play data-safety declaration for the Android wrapper needs the same review. Direct browser calls to `lichess.org` have precedent in the bot bridge (token sent to `lichess.org` only); the server-proxy route matches the current explorer pattern but adds server load and rate-limit exposure.

Lichess games are public, so a user can enter any username, including an opponent's. Low risk, but a deliberate choice should be recorded rather than left implicit.

---

## 8. Known limits and risks

| Risk | Consequence | Mitigation |
|---|---|---|
| Weak signal per position | Wide intervals; many controls "can't tell" | Cluster-robust `z`, opportunity counts, explicit "unclear" label |
| Correlated controls | Arbitrary winner inside a cluster | Baseline update, bootstrap, cluster reporting |
| Multiple comparisons (up to 48 features) | Spurious "best fit" in noise | Simulated null for `z_crit`, held-out gate |
| Most players ≈ Maia at their rating | No finding to report | Treat as a normal result; V2 |
| Elo / temperature confound | Misattributed flatness | Pin Elo; profile shown as a diagnostic |
| Maia label compression at some ratings | "Typical" is a weaker reading there | Disclose; sensitivity run |
| Budget coupling (§4.10) | Clone plays cleaner than the person | V6 sizes it; choose option 1 or 2 |
| Non-smooth engine stages not in the fit | Fitted sliders not exactly recoverable | V3 and V6 use the real pipeline |
| Centered traits depend on the candidate set | Slight mismatch between fit and bot | Match fit floor to the bot's `minProbPct` |
| Eval cost for result cells | Slow on large histories | Progressive stages, sampling, caching |
| Short games and book lines inflate "typical" moves | Diluted signal | Hygiene rules, §4.5 |
| Report wording | Barnum-style flattery | Wording rules: every claim carries a number and a label; V7 is not sufficient evidence alone |
| Privacy text out of date | Policy contradicts behavior | Update before any public release |

---

## 9. Phases

Size: S ≈ days, M ≈ 1–2 weeks, L ≈ weeks, assuming one hobbyist developer. These are guesses, not estimates from measurement.

| Phase | Deliverable | Acceptance | Size |
|---|---|---|---|
| **P0** | Offline Playwright harness: load a Lichess PGN export (clocks on), extract candidate sets and Tier A signals through the unmodified engine, print a table of excess, SE and `z` per control | V1, V2; first look at real signal size; benchmark cost per position; measure real candidate counts | M |
| **P1** | Observable controls: rating, think-time fit, premove rate, repertoire counts, effective-Elo-by-time curve | Reproduces a known bot's timing settings in self-play | S |
| **P2** | Greedy trait fit with null calibration, cluster-robust `z`, CV stopping, bootstrap | V3, V4, V5, V6; decision on §4.10 | L |
| **P3** | Context rules and the scramble module | Held-out gains per cell; scramble effective-Elo curve | M |
| **P4** | In-app flow: username input, fetch, progress, report, "apply to bot," privacy text | V7 pilot | L |
| **P5** | Threshold tuning from pilot data; optional Tier B and C features | Power curve updated | M |

P0 and P1 are valuable on their own and carry little risk. P2 is where the project is decided.

---

## 10. Decisions needed

1. **Framing.** Clone ("play yourself"), diagnosis (report only), or train-against (complement). Affects copy and defaults, not the fit.
2. **Budget coupling.** Accept, or authorise an engine change to decouple push from the Stage 8 ceiling. Decide after V6.
3. **Fetch path.** Browser-direct or server proxy; update `privacy.html` and the Play data-safety form either way. Gated on the anonymous-access test in §7.
4. **Speed classes and minimum data.** Single best class by default, or one fit per class.
5. **Discovery features (Tier C).** Include the 29 custom metrics in the search at the price of a stricter threshold, or keep to the 19 base features at first.
6. **Preset language.** Whether preset names appear in the report at all.
7. **Fitted versus pinned Elo** for the exported bot when the two differ materially.

---

## Appendix A. Control inventory **[code]**

| Group | Ids |
|---|---|
| Move-scoring traits (13) | `tension`, `complexity` (a.k.a. `chaos`), `entropy` (Confounder), `sharpness` (Sharp), `spacecadet`, `fortkx`, `gambito`, `trade`, `structure`, `attacker`, `grabber`, `kingsafety`, `prophylaxis` |
| Not move-scoring (4) | `hustle`, `luck`, `pressure`, `compwin` |
| Piece sliders (6) | pawn, knight, bishop, rook, queen, king |
| Custom-control metrics defined in the engine (29) | `passedPawns`, `pawnAdvance`, `kingZoneAttackers`, `attackedPieces`, `weakSquares`, `hangingPieces`, `centralization`, `outpost`, `material`, `pieceCount`, `queens`, `kingDanger`, `kingShield`, `givesCheck`, `doubledPawns`, `isolatedPawns`, `pawnIslands`, `connectedPawns`, `mobility`, `bishopPair`, `rooksOpenFiles`, `rooksSeventh`, `developedPieces`, `enemyHanging`, `defendedPieces`, `centerControl`, `spaceControl`, `pieceDefense`, `pawnStructure` |
| Rule conditions | `phase`: opening / middlegame / endgame; `result`: winning / losing / equal; `pressure`: self / opp / either |
| Rule targets | board metrics; `trait:<id>`; `piece:<id>`; `strength:cpBudget`, `strength:maiaTemp`, `strength:conviction`, `strength:hardFloor` |

Several custom metrics overlap built-in traits (`pawnStructure` is documented as the `structure` attractor as a gateable control), which adds collinearity if both enter the search.

**Possible dead control found while counting.** The builder's `CUSTOM_METRICS` list has 30 entries; the engine's `_ccMetrics` defines 29. The extra one, `enemyWeakSquares` ("Holes in enemy camp"), appears only in `bot-control-panel.html` and is not defined anywhere in `src/`. The panel's own comment says every id must match an engine key, and the rule loop skips unknown metrics, so the slider probably does nothing. Found by `grep` only; not run. Worth a one-line check independent of this project.

## Appendix B. Notation

| Symbol | Meaning |
|---|---|
| `p_m` | Maia probability of move `m` at the player's rating |
| `C_i` | candidate set at position `i` |
| `s_k(m)`, `S_k(m)` | the engine's signal for control `k` on move `m` |
| `v_k` | slider value, −5…+5 |
| `θ_k` | effective log-weight, `v_k · scale` |
| `B` | CP Budget; `scale = B / (150 · Σ\|v\|)` |
| `T`, `α` | temperature and its reciprocal, `α = 1/T` |
| `U_gj`, `z_j` | game-level score and robust score statistic for candidate `j` |

## Appendix C. Sources in this repository

`Bot_Controls_Technical_Brief.pdf` (pipeline, formulas) · `Bot_Think_Time_Brief.md` · `src/50-bot-engine.js` (`applyMoveAttractors`, rules, phase, pressure) · `src/40-engines.js` (Maia and Stockfish interfaces) · `src/60-bot-ui.js` (`botCollectConfig`) · `bot-control-panel.html` (`ATTRACTORS`, `CUSTOM_METRICS`) · `scripts/measure-attractor-realisation.mjs`, `scripts/check-maia-elo-conditioning.mjs` · `tools/premove-puzzles/` · `privacy.html`. The "Blundermind Lab Notes" artifact was not read in full and may contain relevant prior work.
