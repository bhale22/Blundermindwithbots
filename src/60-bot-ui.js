function botSetTab(tab) {
  botTab = tab;
  // The quick-start block names the bot it will start; a tab change renames it.
  setTimeout(function(){ if (typeof quickBotSync === 'function') quickBotSync(); }, 0);
  ['sf','maia3','maia','lcsf','hybrid'].forEach(t => {
    var btn   = document.getElementById('btab-'+t);
    var panel = document.getElementById('bpanel-'+t);
    if (btn)   btn.classList.toggle('active', t === tab);
    if (panel) panel.style.display = t === tab ? '' : 'none';
  });
  // Auto-init Maia worker when any Maia tab is shown
  if ((tab === 'maia' || tab === 'maia3') && !_maiaWorker) {
    maiaInit();
    _maiaLoadMappings();
  }
}

// ── Phase 5: Opening behavior UI controllers ──────────────────────────────────

function botSetOpeningMode(mode) {
  botOpeningMode = mode;
  ['none','mainline','preferred'].forEach(m => {
    var btn = document.getElementById('obm-' + m);
    if (btn) btn.classList.toggle('active', m === mode);
    var panel = document.getElementById('ob-' + m);
    if (panel) panel.style.display = (m === mode && m !== 'none') ? '' : 'none';
  });
  if (mode === 'preferred') {
    obPrefRenderSlots('white');
    obPrefRenderSlots('black');
    obBuildCuratedPickers();
    // Auto-open search for the active color if no slots set yet
    var activeColor = _obPrefColor || 'white';
    var slots = (botOpeningConfig[activeColor] || []).filter(s => s.name);
    if (!slots.length) {
      setTimeout(() => obPrefOpenSearch(activeColor), 50);
    }
  }
}

function botSetOpeningSrc(src) { botOpeningConfig.source = src; _openingCache.clear(); }

function botSetDeviationResponse(resp) {
  botOpeningConfig.deviationResponse = resp;
  ['engine','mainline'].forEach(r => {
    var b = document.getElementById('obdev-' + r);
    if (b) b.classList.toggle('tc-active', r === resp);
  });
}

// ── Color tabs ────────────────────────────────────────────────────────────────
let _obPrefColor = 'white';

function obPrefSetColor(color) {
  _obPrefColor = color;
  ['white','black'].forEach(c => {
    var btn = document.getElementById('obpref-' + c);
    if (btn) btn.classList.toggle('tc-active', c === color);
    var panel = document.getElementById('obPref' + (c === 'white' ? 'White' : 'Black'));
    if (panel) panel.style.display = c === color ? '' : 'none';
  });
  // Auto-open search if the newly selected color has no slots yet
  var slots = (botOpeningConfig[color] || []).filter(s => s.name);
  if (!slots.length) {
    setTimeout(() => obPrefOpenSearch(color), 30);
  }
}

// ── ECO data loading ──────────────────────────────────────────────────────────
// Loaded once from /data/eco.tsv; used for full-text search.
let _ecoData = null; // [{eco, name, familyPrefix, exactEco}]
// In-flight/settled load promise. Without this, concurrent callers (startup
// kickoff + a bot move + a panel search) each race past the _ecoData guard
// while the first fetch is still pending, so the parse and the log run N times.
// Caching the promise makes the fetch+parse+log happen exactly once.
let _ecoLoadPromise = null;

// Parse a PGN move sequence string into a plain SAN array.
// "1. e4 c5 2. Nf3" → ["e4", "c5", "Nf3"]
function parsePgnMoves(pgn) {
  return pgn
    .replace(/\d+\./g, '')      // strip move numbers
    .trim().split(/\s+/)
    .filter(s => s && !/^\d/.test(s));
}

// ── ECO prefix index ──────────────────────────────────────────────────────────
// Built once after _ecoData loads. Maps first SAN move → entries that start with it,
// so a lookup by first move scans ~50-100 entries instead of all 3,704.
// Key: first move SAN string (e.g. "e4"). Value: array of _ecoData entries.
let _ecoIndex = null; // Map<string, entry[]>

function _buildEcoIndex(data) {
  const idx = new Map();
  for (const entry of data) {
    if (!entry.sanMoves.length) continue;
    const key = entry.sanMoves[0];
    if (!idx.has(key)) idx.set(key, []);
    idx.get(key).push(entry);
  }
  return idx;
}

async function obLoadEcoData() {
  if (_ecoData && _ecoData.length) return _ecoData; // already loaded
  if (_ecoLoadPromise) return _ecoLoadPromise;       // load in flight — share it
  _ecoLoadPromise = _obLoadEcoDataOnce().finally(() => {
    // Keep the resolved promise cached on success (the _ecoData guard covers
    // future calls anyway); only clear it if we ended up with nothing usable,
    // so a later call can retry a genuinely failed load.
    if (!_ecoData || !_ecoData.length) _ecoLoadPromise = null;
  });
  return _ecoLoadPromise;
}

async function _obLoadEcoDataOnce() {
  try {
    const resp = await fetch('/data/eco.tsv');
    if (!resp.ok) throw new Error('eco.tsv ' + resp.status);
    const text = await resp.text();
    const lines = text.trim().split('\n').slice(1); // skip header
    _ecoData = lines.map(line => {
      const parts = line.split('\t');
      const eco = parts[0], name = parts[1], pgn = parts[2];
      if (!eco || !name) return null;
      const familyPrefix = eco.length >= 2 ? eco.slice(0, 2) : eco;
      return {
        eco,
        name: name.trim(),
        exactEco: eco,
        familyPrefix,
        sanMoves: pgn ? parsePgnMoves(pgn) : []  // ← pre-parsed SAN array
      };
    }).filter(Boolean);
    _ecoIndex = _buildEcoIndex(_ecoData);
    console.log('ECO data loaded:', _ecoData.length, 'openings');
    return _ecoData;
  } catch(e) {
    console.warn('Failed to load eco.tsv, falling back to curated index:', e);
    _ecoData = [];
    Object.values(ECO_LIBRARY).forEach(family => {
      Object.values(family).forEach(variations => {
        Object.entries(variations).forEach(([name, data]) => {
          _ecoData.push({
            eco: data.eco, name,
            exactEco: data.eco,
            familyPrefix: data.eco.length >= 2 ? data.eco.slice(0,2) : data.eco,
            sanMoves: []
          });
        });
      });
    });
    _ecoIndex = _buildEcoIndex(_ecoData);
    return _ecoData;
  }
}

// The repertoire's move choice (ticked lines, one-move re-entry, one roll per
// opening per game) is repDecide in 50-bot-engine.js. It replaced
// obPreferredNextMoves / obRepertoireReached, which matched by ECO code: any
// line of the slot's code counted, so a Réti slot played 2.Nf3 against
// 1.e4 d5 and an Italian wandered into the Jerome Gambit.

// Kick off load immediately on script parse so it's ready by the time user opens panel
obLoadEcoData();

// ── Slot rendering ────────────────────────────────────────────────────────────
function obPrefRenderSlots(color) {
  var container = document.getElementById('obPref' + (color === 'white' ? 'White' : 'Black') + 'Slots');
  if (!container) return;
  container.innerHTML = '';
  var slots = (botOpeningConfig[color] || []).filter(s => s.name);
  var totalPct = slots.reduce((s, sl) => s + (sl.weight || 0), 0) || 1;

  slots.forEach(function(slot, i) {
    var pct = Math.round((slot.weight || 0) / totalPct * 100);
    var family = slot.familyPrefix || (slot.eco ? slot.eco.slice(0,2) : '');
    var rangeLabel = family ? (family + '0\u2013' + family + '9') : '';
    var matchLabel = slot.exactEco
      ? 'prefers ' + slot.exactEco + (rangeLabel ? ' \xb7 stays in ' + rangeLabel : '')
      : (rangeLabel ? 'stays in ' + rangeLabel : '');

    var chip = document.createElement('div');
    chip.style.cssText = 'padding:5px 7px;background:var(--bg-panel2);' +
      'border:0.5px solid var(--border);border-radius:4px;margin-bottom:4px;';

    chip.innerHTML =
      '<div style="display:flex;align-items:center;gap:4px;">' +
        '<span style="flex:1;font-size:9px;color:var(--text-primary);">' +
          slot.name + ' <span style="color:var(--text-dim);font-size:8px;">(' + (slot.eco || '') + ')</span>' +
        '</span>' +
        (slots.length > 1
          ? '<input type="number" id="obw-' + color + '-' + i + '" min="1" max="100" value="' + pct + '"' +
            ' style="width:34px;font-size:9px;padding:1px 3px;text-align:right;' +
            'background:var(--bg-panel2);border:0.5px solid var(--border);border-radius:3px;color:var(--text-primary);"' +
            ' oninput="obPrefSetPct(\'' + color + '\',' + i + ',this.value)">' +
            '<span style="font-size:8px;color:var(--text-dim);">%</span>'
          : '<span style="font-size:8px;color:var(--text-dim);">100%</span>') +
        '<button onclick="obPrefRemoveSlot(\'' + color + '\',' + i + ')"' +
          ' style="font-size:9px;padding:1px 5px;background:rgba(200,40,40,0.1);' +
          'border:0.5px solid rgba(200,40,40,0.3);border-radius:3px;color:#c84040;cursor:pointer;">&#215;</button>' +
      '</div>' +
      (matchLabel ? '<div style="font-size:7px;color:var(--text-dim);margin-top:2px;">' + matchLabel + '</div>' : '');

    container.appendChild(chip);
  });

  // Show/hide deviation panel
  var anySlots = (botOpeningConfig.white||[]).filter(s=>s.name).length +
                 (botOpeningConfig.black||[]).filter(s=>s.name).length;
  var devPanel = document.getElementById('obPrefDeviation');
  if (devPanel) devPanel.style.display = anySlots ? '' : 'none';
}

// Percentage edit with proportional redistribution
function obPrefSetPct(color, editIdx, rawVal) {
  var slots = botOpeningConfig[color];
  if (!slots || slots.length < 2) return;
  var newPct = Math.max(1, Math.min(99, parseInt(rawVal) || 1));
  var others = slots.filter((_, i) => i !== editIdx);
  var otherTotal = others.reduce((s, sl) => s + (sl.weight || 0), 0) || 1;
  var remaining = 100 - newPct;

  // Redistribute remaining % proportionally among the other slots
  slots.forEach((sl, i) => {
    if (i === editIdx) {
      sl.weight = newPct;
    } else {
      sl.weight = Math.max(1, Math.round((sl.weight || 0) / otherTotal * remaining));
    }
  });

  // Fix any rounding drift so total stays at 100
  var drift = 100 - slots.reduce((s, sl) => s + sl.weight, 0);
  for (var i = 0; i < slots.length && drift !== 0; i++) {
    if (i !== editIdx) { slots[i].weight += drift; drift = 0; }
  }

  // Update other inputs in-place without full re-render (avoids losing cursor)
  slots.forEach((sl, i) => {
    if (i !== editIdx) {
      var inp = document.getElementById('obw-' + color + '-' + i);
      if (inp) inp.value = sl.weight;
    }
  });

  _openingCache.clear();
}

function obPrefRemoveSlot(color, idx) {
  if (botOpeningConfig[color]) {
    botOpeningConfig[color].splice(idx, 1);
    // Re-equalise weights
    var slots = botOpeningConfig[color];
    if (slots.length) {
      var eq = Math.floor(100 / slots.length);
      slots.forEach((sl, i) => { sl.weight = i === 0 ? 100 - eq*(slots.length-1) : eq; });
    }
  }
  obPrefRenderSlots(color);
  _openingCache.clear();
}

// ── Curated picker (sliding nested, per color) ────────────────────────────────
let _curatedState = { white: { level: 0, family: null }, black: { level: 0, family: null } };

function obBuildCuratedPickers() {
  ['white','black'].forEach(color => {
    var container = document.getElementById('obCurated' + (color==='white'?'White':'Black'));
    if (!container || container.dataset.built) return;
    container.dataset.built = '1';
    obCuratedRenderFamilies(color);
  });
}

function obCuratedRenderFamilies(color) {
  var container = document.getElementById('obCurated' + (color==='white'?'White':'Black'));
  if (!container) return;
  container.innerHTML = '';
  _curatedState[color] = { level: 0, family: null };

  Object.keys(ECO_LIBRARY).forEach(family => {
    var btn = document.createElement('button');
    btn.className = 'ob-pick-btn';
    btn.innerHTML = '<span>' + family + '</span><span class="ob-pick-chevron">\u203a</span>';
    btn.onclick = () => obCuratedRenderVariations(color, family);
    container.appendChild(btn);
  });
}

function obCuratedRenderVariations(color, family) {
  var container = document.getElementById('obCurated' + (color==='white'?'White':'Black'));
  if (!container) return;
  container.innerHTML = '';
  _curatedState[color] = { level: 1, family };

  // Back button
  var back = document.createElement('button');
  back.className = 'ob-pick-btn';
  back.style.color = 'var(--text-dim)';
  back.innerHTML = '\u2039 ' + family;
  back.onclick = () => obCuratedRenderFamilies(color);
  container.appendChild(back);

  var variations = ECO_LIBRARY[family];
  Object.keys(variations).forEach(varName => {
    var entries = variations[varName];
    var entryKeys = Object.keys(entries);
    var btn = document.createElement('button');
    btn.className = 'ob-pick-btn';
    if (entryKeys.length === 1 && entryKeys[0] === varName) {
      // Leaf — select directly
      var d = entries[varName];
      btn.innerHTML = '<span>' + varName + ' <span style="font-size:7px;color:var(--text-dim);">(' + d.eco + ')</span></span>';
      btn.onclick = () => obCuratedSelect(color, varName, d, true);
    } else {
      btn.innerHTML = '<span>' + varName + '</span><span class="ob-pick-chevron">\u203a</span>';
      btn.onclick = () => obCuratedRenderSpecific(color, family, varName, entries);
    }
    container.appendChild(btn);
  });
}

function obCuratedRenderSpecific(color, family, varName, entries) {
  var container = document.getElementById('obCurated' + (color==='white'?'White':'Black'));
  if (!container) return;
  container.innerHTML = '';

  var back = document.createElement('button');
  back.className = 'ob-pick-btn';
  back.style.color = 'var(--text-dim)';
  back.innerHTML = '\u2039 ' + varName;
  back.onclick = () => obCuratedRenderVariations(color, family);
  container.appendChild(back);

  Object.entries(entries).forEach(([name, data]) => {
    var btn = document.createElement('button');
    btn.className = 'ob-pick-btn';
    btn.innerHTML = '<span>' + name + ' <span style="font-size:7px;color:var(--text-dim);">(' + data.eco + ')</span></span>';
    btn.onclick = () => obCuratedSelect(color, name, data, false);
    container.appendChild(btn);
  });
}

// isFamilyPick = true when selected from curated (prefix match); false = variation-level exact
function obCuratedSelect(color, name, data, isFamilyPick) {
  var entry = {
    name,
    eco: data.eco,
    exactEco:     isFamilyPick ? null     : data.eco,
    familyPrefix: isFamilyPick ? data.prefix : (data.eco.length >= 2 ? data.eco.slice(0,2) : data.eco),
    ecoDisplay:   data.eco,
    weight: 0  // will be equalised below
  };
  obPrefAddSlot(color, entry);
  // Return to family list after selection
  obCuratedRenderFamilies(color);
}

// Only close the search/curated panel if focus has moved outside the whole
// preferred-openings panel. This prevents the onblur on the search input from
// killing the curated dropdown when the user clicks a family/variation button.
function obPrefMaybeClose(color) {
  var sfx = color === 'white' ? 'White' : 'Black';
  var panel = document.getElementById('obPref' + sfx);
  if (!panel) { obPrefCloseSearch(color); return; }
  var focused = document.activeElement;
  // If focus is still inside this color's panel, do not close
  if (focused && panel.contains(focused)) return;
  obPrefCloseSearch(color);
}

// ── Search ────────────────────────────────────────────────────────────────────
function obPrefOpenSearch(color) {
  var sfx       = color === 'white' ? 'White' : 'Black';
  var searchBox = document.getElementById('obPrefSearch' + sfx);
  var input     = document.getElementById('obPrefSearchInput' + sfx);
  var addBtn    = document.getElementById('obAddBtn' + sfx);
  var slider    = document.getElementById('obSlider' + sfx);
  if (!searchBox) return;
  searchBox.style.display = '';
  if (slider)  slider.style.display  = '';   // show curated alongside search
  if (addBtn)  addBtn.style.display  = 'none';
  if (input) { input.value = ''; setTimeout(() => input.focus(), 40); }
  var results = document.getElementById('obPrefResults' + sfx);
  if (results) { results.style.display = 'none'; results.innerHTML = ''; }
  // Always reset curated picker to top-level family list when (re-)opening
  obCuratedRenderFamilies(color);
}

function obPrefCloseSearch(color) {
  var sfx       = color === 'white' ? 'White' : 'Black';
  var searchBox = document.getElementById('obPrefSearch' + sfx);
  var addBtn    = document.getElementById('obAddBtn' + sfx);
  var slider    = document.getElementById('obSlider' + sfx);
  if (searchBox) searchBox.style.display = 'none';
  if (slider)   slider.style.display    = 'none'; // hide curated when search closes
  if (addBtn)   addBtn.style.display    = '';
}

async function obPrefFilterSearch(color, query) {
  var results = document.getElementById('obPrefResults' + (color==='white'?'White':'Black'));
  if (!results) return;
  var q = query.trim().toLowerCase();
  if (!q) { results.style.display = 'none'; results.innerHTML = ''; return; }

  // Ensure ECO data is loaded (usually already done at startup)
  var data = await obLoadEcoData();

  var matches = data.filter(e =>
    e.name.toLowerCase().includes(q) ||
    e.eco.toLowerCase().startsWith(q)
  ).slice(0, 15);

  if (!matches.length) {
    results.innerHTML = '<div style="padding:5px 10px;font-size:8px;color:var(--text-dim);">No matches</div>';
    results.style.display = '';
    return;
  }

  results.innerHTML = '';
  matches.forEach(entry => {
    var row = document.createElement('button');
    row.style.cssText = 'display:block;width:100%;text-align:left;padding:5px 10px;' +
      'font-size:9px;background:none;border:none;border-bottom:0.5px solid var(--border);' +
      'color:var(--text-primary);cursor:pointer;line-height:1.4;';
    // Highlight matching substring in name
    var q2 = query.trim();
    var highlighted = entry.name.replace(
      new RegExp('(' + q2.replace(/[.*+?^${}()|[\]\\]/g,'\\$&') + ')', 'gi'),
      '<span style="color:var(--accent);font-weight:600;">$1</span>'
    );
    row.innerHTML = highlighted +
      ' <span style="color:var(--text-dim);font-size:8px;">(' + entry.eco + ')</span>';
    row.onmousedown = (e) => {
      e.preventDefault();
      obPrefAddSlot(color, {
        name: entry.name,
        eco: entry.eco,
        exactEco: entry.eco,
        familyPrefix: entry.familyPrefix,
        ecoDisplay: entry.eco,
        weight: 0
      });
      obPrefCloseSearch(color);
    };
    results.appendChild(row);
  });
  results.style.display = '';
}

function obPrefAddSlot(color, entry) {
  if (!botOpeningConfig[color]) botOpeningConfig[color] = [];
  if (botOpeningConfig[color].length >= 10) return;
  // Prevent duplicate by exact ECO
  if (entry.exactEco && botOpeningConfig[color].some(s => s.exactEco === entry.exactEco)) return;

  botOpeningConfig[color].push(entry);

  // Re-equalise all weights as whole percentages summing to 100
  var slots = botOpeningConfig[color];
  var eq = Math.floor(100 / slots.length);
  var rem = 100 - eq * slots.length;
  slots.forEach((sl, i) => { sl.weight = eq + (i === 0 ? rem : 0); });

  obPrefRenderSlots(color);
  _openingCache.clear();
}

// Restore UI after config load
function obRestorePreferredUI() {
  obPrefRenderSlots('white');
  obPrefRenderSlots('black');
  obBuildCuratedPickers();
  var resp = botOpeningConfig.deviationResponse || 'engine';
  botSetDeviationResponse(resp);
}

// ── End phase 5 UI controllers ──────────────────────────────────────────────────────

function botSetTpBtn(val) {
  botTimePressure = val;
  botTempPressureMult = { steady: 0, normal: 1, panicky: 2.5 }[val] ?? 1;
  const descs = {
    steady: 'Stays near top move even when flagging',
    normal: 'Gradually widens move choice as clock drops',
    panicky: 'Picks among top 10 moves randomly under pressure'
  };
  ['steady','normal','panicky'].forEach(v => {
    document.getElementById('tp-'+v).classList.toggle('active', v === val);
  });
  document.getElementById('tpDesc').textContent = descs[val] || '';
}

// ── Think Time Mode selector ─────────────────────────────────────────────────
// botTimeBehavior: 'pace' | 'instant' | 'mirror'
// 'pace'    — entropy-based delay from botPace slider (default)
// 'instant' — zero artificial delay; engine result plays as soon as ready
// 'mirror'  — bot averages human's recent move times (rolling window, ±20% jitter)
function botSetTimeBehavior(val) {
  botTimeBehavior = val;
  const descs = {
    pace:    'Entropy-based delay from pace slider',
    instant: 'No delay — bot plays as soon as engine responds',
    mirror:  'Bot averages your recent move times (±20% jitter)'
  };
  ['pace','instant','mirror'].forEach(v => {
    document.getElementById('tb-'+v).classList.toggle('active', v === val);
  });
  const descEl = document.getElementById('tbDesc');
  if (descEl) descEl.textContent = descs[val] || '';
  // Grey out pace slider when it has no effect
  const paceRow = document.getElementById('botPaceRow');
  if (paceRow) paceRow.style.opacity = (val === 'pace') ? '1' : '0.4';
}

function botSetPlayerColor(col) {
  if (!['white','black','random'].includes(col)) col = 'random';
  botColorPref = col;
  // Keep botPlayerColor concrete even while the preference says random, so
  // anything that reads it before a game starts still gets a real colour.
  // botStart() does the authoritative roll.
  if (col !== 'random') botPlayerColor = col;
  ['white','black','random'].forEach(v => {
    const el = document.getElementById('pcolor-'+v);
    if (el) el.classList.toggle('active', v === col);
  });
  // Both mirrors of the quick-start colour: the sidebar block and the
  // first-visit welcome panel.
  document.querySelectorAll('#quickBotColor, #bmwBotColor').forEach(sel => {
    if (sel.value !== col) sel.value = col;
  });
}

// ── Variant: standard chess or Chess960 ─────────────────────────────────────
// A setting of the game, like the colour: the builder's Play as picker and the
// quick start both show it, and a Chess960 bot game is dealt a fresh start
// position every game (botStart). A Lichess game plays whatever the challenge
// was, whatever this says.
let botVariantPref = 'standard';
function botSetVariant(v) {
  if (v !== 'chess960') v = 'standard';
  botVariantPref = v;
  document.querySelectorAll('#quickBotVariant').forEach(sel => {
    if (sel.value !== v) sel.value = v;
  });
}

// Hybrid slot management
function botAddHybridSlot() {
  const slot = { type: 'sf', level: 8, weight: 33 };
  botHybridSlots.push(slot);
  botRenderHybridSlots();
}

function botRenderHybridSlots() {
  const container = document.getElementById('hybridSlots');
  if (!container) return;
  container.innerHTML = '';
  botHybridSlots.forEach(function(slot, i) {
    const div = document.createElement('div');
    div.className = 'hybrid-slot';

    // Type selector
    const sel = document.createElement('select');
    sel.onchange = function() { botHybridSlots[i].type = this.value; botRenderHybridSlots(); };
    ['sf','maia'].forEach(function(v) {
      const opt = document.createElement('option');
      opt.value = v; opt.textContent = v === 'sf' ? 'Stockfish' : 'Lichess Explorer';
      if (slot.type === v) opt.selected = true;
      sel.appendChild(opt);
    });
    div.appendChild(sel);

    // Level input (Stockfish only)
    if (slot.type === 'sf') {
      const lbl = document.createElement('label');
      lbl.style.cssText = 'font-size:8px;color:var(--text-dim);';
      lbl.textContent = 'Lvl ';
      const lvlIn = document.createElement('input');
      lvlIn.type = 'number'; lvlIn.min = '1'; lvlIn.max = '20';
      lvlIn.value = String(slot.level || 8);
      lvlIn.style.cssText = 'width:38px;';
      lvlIn.onchange = function() { botHybridSlots[i].level = parseInt(this.value) || 8; };
      lbl.appendChild(lvlIn);
      div.appendChild(lbl);
    }

    // Weight input
    const wlbl = document.createElement('label');
    wlbl.style.cssText = 'font-size:8px;color:var(--text-dim);margin-left:auto;';
    wlbl.textContent = '% ';
    const wIn = document.createElement('input');
    wIn.type = 'number'; wIn.min = '1'; wIn.max = '100';
    wIn.value = String(slot.weight || 0);
    wIn.style.cssText = 'width:38px;';
    wIn.onchange = function() { botHybridSlots[i].weight = parseInt(this.value) || 0; botUpdateHybridTotal(); };
    wlbl.appendChild(wIn);
    div.appendChild(wlbl);

    // Remove button
    const rm = document.createElement('button');
    rm.className = 'rm-btn'; rm.textContent = '✕';
    rm.onclick = function() { botHybridSlots.splice(i, 1); botRenderHybridSlots(); };
    div.appendChild(rm);

    container.appendChild(div);
  });
  botUpdateHybridTotal();
}

function botUpdateHybridTotal() {
  const total = botHybridSlots.reduce((s, sl) => s + (sl.weight || 0), 0);
  const el = document.getElementById('hybridTotalVal');
  if (el) { el.textContent = total; el.style.color = Math.abs(total - 100) < 2 ? '#5ad490' : '#c84040'; }
}

// ── Start / Stop bot ─────────────────────────────────────────────────────────
// ── Bot time control selector (new two-row UI) ───────────────────────────────
let _botBaseMin = 0;  // 0 = untimed
let _botIncSec  = 0;

function botSetBaseMin(min) {
  _botBaseMin = min;
  document.querySelectorAll('[id^="tcm-"]').forEach(function(b) {
    b.classList.toggle('tc-active', b.id === 'tcm-' + min);
  });
  _botUpdateTCDisplay();
}

function botSetIncSec(sec) {
  _botIncSec = sec;
  document.querySelectorAll('[id^="tci-"]').forEach(function(b) {
    b.classList.toggle('tc-active', b.id === 'tci-' + sec);
  });
  _botUpdateTCDisplay();
}

function _botUpdateTCDisplay() {
  var el = document.getElementById('tcDisplay');
  if (!el) return;
  if (_botBaseMin === 0) {
    el.textContent = 'Untimed';
    botSelectedTC = 'untimed';
    return;
  }
  var incStr = _botIncSec > 0 ? ' + ' + _botIncSec + 's' : '';
  el.textContent = _botBaseMin + ' min' + incStr;
  // Store as custom TC
  var key = 'custom';
  TIME_CONTROLS.custom = { label: _botBaseMin + '+' + _botIncSec, time: _botBaseMin * 60, inc: _botIncSec };
  botSelectedTC = key;
}

// Legacy botSetTC kept for save/load compatibility
function botSetTC(key) {
  botSelectedTC = key;
  // Map legacy keys back to new UI
  var legacyMap = {
    'untimed': [0,0], 'bullet': [1,0], 'blitz3': [3,2],
    'blitz5': [5,0], 'rapid10': [10,0], 'rapid15': [15,10], 'tournament': [30,0]
  };
  if (legacyMap[key]) {
    botSetBaseMin(legacyMap[key][0]);
    botSetIncSec(legacyMap[key][1]);
  }
}

// ── Bot name generation ──────────────────────────────────────────────────────
function botGenerateName() {
  // Check if user has set a custom name
  var nameEl = document.getElementById('botNameInput');
  if (nameEl && nameEl.value.trim()) return nameEl.value.trim();

  // A preset goes by its own name, and botEngineTag says what it runs on.
  if (window._bcpPresetName) return window._bcpPresetName;

  // Auto-generate from settings
  var tabLabel = '';
  // Name the rating the engine plays at, with or without a book in front of it
  // ('lcsf', 'maia'). A book's own rating is no use here: it is snapped down to
  // a Lichess band, so a 1950 book reads 1800, and botEngineTag already says
  // when the book is the one playing.
  if (botTab === 'sf' || botTab === 'lcsf') {
    tabLabel = 'Flounder ' + flounderSliderElo();
  } else if (botTab === 'maia3' || botTab === 'maia') {
    tabLabel = (typeof botNetName === 'function' ? botNetName() : 'Maia') + ' ' + (maia3SelectedRating || '1200');
  } else if (botTab === 'hybrid') {
    tabLabel = 'Hybrid Bot';
  }
  // "Custom" means the same as the readout under the opponent picker and the
  // builder's Personality pill, so the three cannot disagree.
  return (tabLabel && _quickBotPersonaInfo().has ? 'Custom ' : '') + tabLabel;
}

// Sets the player name display for the bot and human
function botEngineTag() {
  // Show live engine type after first move (no level — keeps player guessing on SF/hybrid)
  if (lastBotMoveSource) {
    return ' ‹' + lastBotMoveSource + '›';
  }
  // Before first move: show configured tab type only
  if (botTab === 'maia3')  return ' ‹Maia3›';
  if (botTab === 'maia')   return ' ‹LC+Maia›';
  if (botTab === 'lcsf')   return ' ‹Book+Flounder›';
  if (botTab === 'sf')     return ' ‹Flounder›';
  if (botTab === 'hybrid') return ' ‹Hybrid›';
  return '';
}

function botUpdatePlayerNames(humanColor) {
  var botName   = (typeof pzBotName === 'function' && pzBotName()) || (botGenerateName() + botEngineTag());
  var humanName = (typeof lichessOpponentName === 'function' && lichessOpponentName()) || 'You';
  var nameW = document.querySelector('#playerBoxW .player-name');
  var nameB = document.querySelector('#playerBoxB .player-name');
  if (humanColor === 'white') {
    if (nameW) nameW.textContent = humanName;
    if (nameB) nameB.textContent = botName;
  } else {
    if (nameW) nameW.textContent = botName;
    if (nameB) nameB.textContent = humanName;
  }
}

// Brief amber toast for engine problems — auto-dismisses after 6 s
function showEngineWarning(msg) {
  var existing = document.getElementById('bm-engine-warn');
  if (existing) existing.remove();
  var d = document.createElement('div');
  d.id = 'bm-engine-warn';
  d.style.cssText = 'position:fixed;bottom:90px;left:50%;transform:translateX(-50%);' +
    'background:#1e1200;border:1px solid rgba(235,140,0,0.65);border-radius:6px;' +
    'color:#f0ede8;font-size:12px;padding:10px 20px;z-index:9999;max-width:360px;' +
    'text-align:center;box-shadow:0 4px 22px rgba(0,0,0,0.75);pointer-events:none;';
  d.textContent = msg;
  document.body.appendChild(d);
  setTimeout(function(){ if(d.parentNode) d.parentNode.removeChild(d); }, 6000);
}

function _checkEngineReady(tab) {
  var sfTabs = ['sf','stockfish','lcsf','hybrid'];
  var maiaTabs = ['maia3','maia','lcmaia','hybrid'];
  if (sfTabs.includes(tab)) {
    if (typeof sfBrowserSupport === 'function' && sfBrowserSupport()) {
      showEngineWarning('⚠ ' + sfUnsupportedText());
    } else if (sfWorker && !sfReady) {
      showEngineWarning('⚠ The engine is loading — the first move may be delayed.');
    } else if (!sfWorker) {
      // Will be started by sfInit() — no warning needed, just inform
    }
  }
  // A Stoat bot plays Stoat once it is here, and Maia 3 until then
  // (botMaiaNetReady); say which, so the stand-in is never a surprise.
  if ((tab === 'maia3' || tab === 'maia') && typeof botMaiaNet !== 'undefined' && botMaiaNet === 'stoat' &&
      typeof _stoat !== 'undefined') {
    if (_stoat.ready) return;
    var bst = _stoat.status;
    var m3 = (typeof _maiaReady !== 'undefined') && _maiaReady;
    if (bst === 'error') {
      showEngineWarning('⚠ Stoat failed to load' + (m3 ? ' — Maia 3 is playing instead.' : '. Try reloading the page.'));
    } else {
      showEngineWarning('⚠ Stoat is loading' + (m3 ? ' — Maia 3 plays until it is ready.' : ' — the first move may be delayed.'));
    }
    return;
  }
  if (maiaTabs.includes(tab)) {
    var st = (typeof _maiaStatus !== 'undefined') ? _maiaStatus : 'idle';
    var rdy = (typeof _maiaReady !== 'undefined') ? _maiaReady : false;
    if (!rdy) {
      if (st === 'no-cache') {
        showEngineWarning('⚠ Maia 3 model not downloaded. Open the bot panel and download it first.');
      } else if (st === 'error') {
        showEngineWarning('⚠ Maia 3 failed to load. Try reloading the page.');
      } else if (st === 'downloading' || st === 'loading') {
        showEngineWarning('⚠ Maia 3 is loading — the first move may be delayed.');
      }
    }
  }
}

async function botStart() {
  // A tab hosting the Lichess bot starts games only for Lichess.
  if (typeof lichessHosting === 'function' && lichessHosting() &&
      !(typeof lichessStartingGame === 'function' && lichessStartingGame())) {
    lichessExplainLock();
    return;
  }
  // Guard: starting (or restarting) a game while one is in progress forfeits
  // it — online game OR an active bot game with moves already played.
  //
  // A posted challenge counts too, even though nothing is being played. It used
  // to slip through: post a challenge, go back to the board, start a bot game —
  // then whenever someone accepted, the accept tore the bot game down mid-play.
  // Requiring the challenge to be withdrawn first is what makes that impossible.
  const _live    = typeof _isLiveGame === 'function' && _isLiveGame();
  const _pending = typeof _isPendingChallenge === 'function' && _isPendingChallenge();
  // Try again / Next on a premove puzzle replaces a puzzle game, which has
  // nothing to forfeit.
  const _pzRestart = window._pzStarting && typeof pzGameOnBoard === 'function' && pzGameOnBoard();
  if ((_live || _pending) && !_pzRestart) {
    if (!confirmAbandonLiveGame('Start a new bot game')) return;
    // Tear down an online game; an active bot game is replaced below anyway
    if (typeof mpRoomId !== 'undefined' && mpRoomId) {
      // Only an actual game can be resigned — a standing offer is just withdrawn.
      if (_live && typeof mpWs !== 'undefined' && mpWs && mpWs.readyState === WebSocket.OPEN) {
        try { mpWs.send(JSON.stringify({ type: 'resign' })); } catch(e) {}
      }
      if (typeof mpLeave === 'function') mpLeave();
    }
  }

  // The player's own game closes premove puzzles, which gives their bot back
  // before anything below reads it.
  if (!window._pzStarting && typeof pzLeave === 'function') pzLeave(true);

  // This is the bot that was played, whatever happens to the game. A puzzle's
  // borrowed opponent is not the player's bot.
  if (!window._pzStarting) bmLastBotSave();

  botActive = false;
  botThinking = false;
  _botGameGen++;   // invalidate any in-flight botMakeMove from the previous game
  if (typeof botPremoveReset === 'function') botPremoveReset(); // drop stale premove + stats
  clearGhostPieces();
  botGhostResponses = {};
  botLastHoverSq = -1;

  // Check engine readiness and warn the user if something isn't loaded. A
  // premove puzzle's card says so itself, with a download button, instead of
  // toasting on every Try again.
  if (!window._pzStarting) _checkEngineReady(botTab);

  // Pre-init Stockfish in background
  if (botTab !== 'maia') sfInit().catch(e => console.warn('SF init:', e));
  // Signal a new game to SF so its transposition table is cleared once,
  // not on every single move (which would actively hurt its play quality).
  if (sfWorker && sfReady) {
    sfWorker.postMessage('ucinewgame');
    // Clearing it is timed as part of the next search: not a speed reading.
    if (typeof _sfAfterNewGame !== 'undefined') _sfAfterNewGame = true;
  }
  sfCurrentSkillLevel = -1; // force skill-level to be (re)sent on first move

  // Clear any leftover multiplayer display state so it doesn't interfere with
  // board-flip logic in render() and getSq() (which OR boardFlipped with mpRole).
  mpRoomId = null;
  mpRole = null;

  // Apply player color FIRST so boardFlipped is correct before resetGame renders.
  // Always resolve 'random' here and write it back so all downstream code that
  // reads botPlayerColor (botClockMs, botPostMoveHook, playerColor, etc.) is consistent.
  let pc = (typeof botColorPref !== 'undefined') ? botColorPref : botPlayerColor;
  if (pc === 'random') pc = Math.random() < 0.5 ? 'white' : 'black';
  botPlayerColor = pc;
  boardFlipped = (pc === 'black');
  viewFlip = false;   // new seat, so any view flip is spent
  // Sync the CSS class so player boxes rearrange to match board orientation
  var _bc = document.getElementById('board-col');
  if (_bc) _bc.classList.toggle('board-flipped', boardFlipped);

  // Apply time control then reset board (render() inside resetGame will use correct flip)
  clockInit(botSelectedTC || 'untimed');
  resetGame();

  // "Play from here": consume a pending custom start position (from replay or
  // a loaded PGN). Restart Bot Game re-starts from the standard position.
  var _customStart = false;
  if (window._pendingStartPos && window._pendingStartPos.fen) {
    const sp = window._pendingStartPos;
    window._pendingStartPos = null;
    // A position from a Chess960 game (its review, or a Lichess Chess960
    // game's deal) is played as Chess960: that decides which rooks castle.
    if (sp.chess960) setChess960(true);
    _customStart = applyStartPosition(sp.fen, sp.sans, sp.base);
  } else if (botVariantPref === 'chess960' && !window._pzStarting &&
             !(typeof lichessStartingGame === 'function' && lichessStartingGame())) {
    // Chess960: a fresh start position every game, as on Lichess.
    setChess960(true);
    const _n960 = chess960RandomNumber();
    applyStartPosition(chess960StartFen(_n960), []);
    console.log('[Chess960] Position ' + _n960 + ': ' + chess960BackRank(_n960));
  }

  // Phase 1: reset move history and capture starting clock for fracRemaining
  botMoveHistory = [];
  botSanHistory  = [];
  botOppClockMs = null;
  // Sample per-game opening familiarity jitter. Lower ELO bots have uneven
  // book knowledge (high variance); higher ELO bots are more consistent.
  // Variance shrinks from ±3 plies at 600 to ±1 ply at 2600.
  {
    const _elo = (typeof botEffectiveElo === 'function') ? botEffectiveElo() : 1500;
    const _t   = Math.max(0, Math.min(1, (_elo - 600) / 2000));
    const _range = 3 - _t * 2; // 3 at 600 ELO, 1 at 2600
    _bookFamiliarityJitter = (Math.random() * 2 - 1) * _range;
  }
  // Reset explorer-confidence state so familiarity and surprise start fresh.
  _explorerConfidence    = null;
  _explorerSurpriseBoost = 0;
  _botLastBookMove       = null;
  // Opening stages for the colour the bot plays this game (the human is pc).
  // Repertoire and Main Line are separate switches, run in that order; see
  // the flags in the app shell.
  const _resolvedBotCol = (pc === 'white' ? 'black' : 'white');
  const _stageCol = _resolvedBotCol === 'white' ? 'White' : 'Black';
  const _repOn = !!botOpeningConfig['rep' + _stageCol];
  const _mlOn  = !!botOpeningConfig['mainLine' + _stageCol];
  botOpeningMode = _repOn ? 'preferred' : _mlOn ? 'mainline' : 'none';
  // The repertoire's "No opening sequence" slot, rolled once for the game. Not
  // in Chess960, where the repertoire sits out and its slot has nothing to skip.
  const _noOpening = _repOn && !chess960 && botOpeningSkipsThisGame(_stageCol);
  botNoOpeningThisGame = _noOpening;
  if (_noOpening) {
    console.log('[Opening] No opening sequence this game (' +
      Math.round(100 * botOpeningConfig['none' + _stageCol]) + '% of games as ' + _stageCol +
      '): the bot plays its own moves from move 1');
  }
  // The repertoire starts each game on its lines, with no rolls taken yet.
  botRepState = repNewState();
  if (_repOn && !_noOpening) {
    const _hasSlots = (botOpeningConfig[_resolvedBotCol] || [])
                        .filter(s => s.name).length > 0;
    // Frequency roll: if < 100%, sometimes skip openings for this game
    const _freqRoll = (botOpeningFrequencyPct >= 100) || (Math.random() * 100 < botOpeningFrequencyPct);
    preferredOpeningActive = _hasSlots && _freqRoll;
  } else {
    preferredOpeningActive = false;
  }
  // Custom-position start: repertoire lines assume the standard opening — skip
  // them. The Main Line and the engine's book stay on: the explorer queries by
  // FEN, so for classic positions it supplies genuine human move frequencies.
  if (_customStart) preferredOpeningActive = false;
  // No opening sequence is the whole sequence: the Main Line sits it out too.
  mainLineActive = _mlOn && !_noOpening;
  // A Lichess opponent's "book", on a bot that takes it (botChatBook), is the
  // Main Line's stage instead: the Lichess explorer, each move as often as it
  // was played, or no book. The repertoire is the bot's own and stays.
  if (typeof botChatBook !== 'undefined' && botChatBook != null && !chess960) {
    mainLineActive = botChatBook;
    if (!preferredOpeningActive) botOpeningMode = mainLineActive ? 'mainline' : 'none';
    if (mainLineActive) console.log('[Opening] Book from the Lichess chat: Lichess games at ' +
      _openingBookQuery().ratings + ', each move as often as played, until fewer than ' + bookMinGames() + ' games');
  }
  // The engine's book is part of the engine, not of Opening Behavior: the
  // lcsf / maia tabs are "explorer, then engine" by definition, and a blend
  // asks via botEngineBook.
  lichessExplorerActive = !!botEngineBook || botTab === 'lcsf' || botTab === 'maia';
  // Chess960: the repertoire's lines, the Main Line and the engine's book are
  // all standard chess, so they sit out. The Chess960 row in Opening Behavior
  // is the opening instead: off, the engine plays from move 1; on, the Lichess
  // 960 book plays on the Main Line's path (botGetOpeningMove picks the most
  // common move or samples) until Min games ends it.
  if (chess960) {
    preferredOpeningActive = false;
    lichessExplorerActive = false;
    mainLineActive = botBook960Mode() !== 'off';
    botOpeningMode = mainLineActive ? 'mainline' : 'none';
    if (mainLineActive) console.log('[Opening] Chess960 book: ' +
      (botBook960Mode() === 'top' ? 'the most common move' : 'moves in proportion to their games') +
      ', Lichess 960 games at ' + _openingBookQuery().ratings + ', until fewer than ' + bookMinGames() + ' games');
  }
  // A new game: no takebacks used, and the opening state as it starts, which
  // a takeback all the way back restores.
  botTakebacksUsed = 0;
  _botPlyStates = [];
  botRecordPlyState();
  // clockTimeW/B are set by clockInit — capture now as the baseline
  try {
    if (typeof clockTimeW !== 'undefined' && clockControl !== 'untimed') {
      botStartClockMs = (botPlayerColor === 'black' ? clockTimeW : clockTimeB) * 1000;
    } else {
      botStartClockMs = null;
    }
  } catch(e) { botStartClockMs = null; }

  botActive = true;
  _botLastDrawOfferPly = -99;

  // Show the Resign/Draw row in the beginner shell so draw offers work vs bots
  var _gaEl = document.getElementById('gameActions');
  if (_gaEl) _gaEl.style.display = 'flex';

  // Update player name displays
  botUpdatePlayerNames(pc);

  // Update UI
  const startBtn = document.getElementById('botStartBtn');
  const stopBtn  = document.getElementById('botStopBtn');
  const sideBtn  = document.getElementById('botSidebarBtn');
  if (startBtn) startBtn.textContent = '↺ Restart Bot Game';
  if (stopBtn)  stopBtn.style.display = '';
  if (sideBtn)  { sideBtn.style.borderColor = '#22a85a'; }
  var bsEl = document.getElementById('botStatus');
  if (bsEl) bsEl.textContent = 'You play ' + (pc === 'white' ? 'White ♔' : 'Black ♚') +
    (botSelectedTC !== 'untimed' ? ' · ' + botSelectedTC : '');

  closeAllPanels();

  // Start clock if timed
  if (botSelectedTC && botSelectedTC !== 'untimed') clockStart();

  // The pro column swaps its idle actions (73px) for Resign/Draw (39px) once a
  // game is live, and proSync is what performs that swap. Without this call the
  // swap waited for the first move — which reads as the board lurching one move
  // into every game, and on a short viewport it genuinely moves it: the extra
  // 73px overflows the page, and the reflow when it disappears shifts the board.
  if (typeof proSync === 'function') proSync();

  // The beginner shell has exactly the same problem, and on a phone it is
  // worse: Resign and Offer draw live on the game bar under the board, and
  // the quick-start block ("Start Game vs Bot", opponent, colour) has to come
  // down now that there is a game to lose. Both are driven by updateActionBtn,
  // which otherwise waits for updatePlayerBoxes() on the first move — so a
  // fresh game offered you a restart and no way to resign it.
  if (typeof updateActionBtn === 'function') updateActionBtn();

  // If bot plays White (human is Black), bot moves first
  const botColor = pc === 'white' ? 'b' : 'w';
  if (turn === botColor) {
    setTimeout(botMakeMove, 800);
  } else {
    // Human moves first — start timing their first move for mirror mode
    botUserTurnStartMs = Date.now();
  }
}

// ── Takebacks (Nov 2026, Ben) ────────────────────────────────────────────────
// "Take back" sits with Offer draw and Resign in a bot game. It undoes the
// player's last move: with the bot's reply already on the board, both moves
// (the player is on move again, as on Lichess); while the bot is still
// thinking, just the player's move, and the bot's thinking is dropped. The bot
// accepts as many per game as its builder setting says (botTakebackLimit);
// at 0 the button is not shown at all, and once they are used up it stays
// on screen, greyed, saying so. Not on a Lichess host tab (there the same
// limit answers the opponent's requests: _lbOnTakebackAsk) or premove puzzles.
// Later the same day Ben made the button the player's choice: it is off until
// "Take-back button" is turned on in Board settings (takebackButtonOn), and
// never in a 2-player game, whatever the setting.
function _botTakebackPlies() {
  if (typeof gameMovesAlgebraic === 'undefined') return 0;
  const prefix = (typeof _gameStartSans !== 'undefined' && _gameStartSans) ? _gameStartSans.length : 0;
  const played = gameMovesAlgebraic.length - prefix;
  const human = botPlayerColor === 'white' ? 'w' : 'b';
  // Player on move: the last two plies are the bot's reply and the player's
  // move before it. Bot on move: the last ply is the player's.
  if (turn === human) return played >= 2 ? 2 : 0;
  return played >= 1 ? 1 : 0;
}
function botTakebackUi() {
  const live = typeof botActive !== 'undefined' && botActive && !gameOver &&
    typeof takebackButtonOn === 'function' && takebackButtonOn() &&
    !(typeof mpRoomId !== 'undefined' && mpRoomId) &&
    !(typeof inReplay !== 'undefined' && inReplay) &&
    !(typeof lichessGameLive === 'function' && lichessGameLive()) &&
    !(typeof lichessHostTab === 'function' && lichessHostTab()) &&
    !(typeof pzGameOnBoard === 'function' && pzGameOnBoard());
  if (!live || botTakebackLimit === 0) return { show: false };
  const limited = botTakebackLimit > 0;
  const left = limited ? Math.max(0, botTakebackLimit - botTakebacksUsed) : Infinity;
  const k = _botTakebackPlies();
  const enabled = left > 0 && k > 0;
  const title = !(left > 0)
    ? 'This bot accepts ' + botTakebackLimit + ' takeback' + (botTakebackLimit === 1 ? '' : 's') + ' a game, and they are used up'
    : !k ? 'No move of yours to take back yet'
    : (k === 2 ? 'Take back your last move and the bot’s reply' : 'Take back your last move')
      + (limited ? ' (' + left + ' of ' + botTakebackLimit + ' left this game)' : '');
  return { show: true, enabled, limited, left, k, title };
}
// Sidebar row, phone bar and Expert board: one state, three buttons.
function syncTakebackBtns() {
  const st = botTakebackUi();
  const label = n => (st.limited ? n + ' (' + st.left + ')' : n);
  [['takebackBtn', '↶ Take back'], ['pbTakeback', null], ['proTakebackBtn', '↶ Take back']].forEach(([id, txt]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.style.display = st.show ? '' : 'none';
    if (!st.show) return;
    if (txt) el.textContent = label(txt);
    else {
      const l = el.querySelector('.pb-l');
      // The phone bar's labels are one short word (Resign, Draw, Peek): with
      // eight buttons up, "Takeback" was cut off.
      if (l) l.textContent = st.limited ? 'Undo ' + st.left : 'Undo';
    }
    el.title = st.title;
    el.setAttribute('aria-label', st.title);
    if ('disabled' in el) el.disabled = !st.enabled;
    el.classList.toggle('disabled', !st.enabled);
    el.setAttribute('aria-disabled', st.enabled ? 'false' : 'true');
  });
}
// Undo the last k plies and everything the bot had in hand for them. Used by
// Take back, and by a voice correction (33-voice.js), which counts for nothing.
function botRewind(k) {
  // Whatever the bot was working on is for a position about to go: its move
  // in flight (every resume point checks _botGameGen), and a premove it armed.
  _botGameGen++;
  botThinking = false;
  if (typeof botActivePremove !== 'undefined') botActivePremove = null;
  if (typeof _botPremoveGen !== 'undefined') _botPremoveGen++;
  if (typeof botPremoveUpdateBadge === 'function') botPremoveUpdateBadge();
  clearGhostPieces();
  botGhostResponses = {};
  // A draw the bot offered was for that position too.
  const _dt = document.getElementById('bm-bot-draw'); if (_dt) _dt.remove();
  const before = gameMovesAlgebraic.length;
  const n = gameRewindPlies(k);
  if (!n) return 0;
  botMoveHistory.length = Math.max(0, botMoveHistory.length - n);
  botSanHistory.length  = Math.max(0, botSanHistory.length - n);
  botRestorePlyState(before - n);
  // The player is on move again: time this turn for Mirror, and let the bot
  // arm a premove for its reply, as after any bot move.
  botUserTurnStartMs = Date.now();
  if (typeof botPremoveArm === 'function') botPremoveArm();
  updatePlayerBoxes();
  render();
  return n;
}

function botRequestTakeback() {
  const st = botTakebackUi();
  if (!st.show || !st.enabled) return false;
  const n = botRewind(st.k);
  if (!n) { updatePlayerBoxes(); return false; }
  botTakebacksUsed++;
  console.log('[Takeback] ' + n + ' move' + (n === 1 ? '' : 's') + ' taken back (' + botTakebacksUsed +
    (botTakebackLimit > 0 ? ' of ' + botTakebackLimit : '') + ' this game)');
  const left = botTakebackLimit > 0 ? Math.max(0, botTakebackLimit - botTakebacksUsed) : null;
  if (typeof speechEvent === 'function') speechEvent(n === 2 ? 'Took back your move and the reply' : 'Took back your move');
  const bs = document.getElementById('botStatus');
  if (bs) bs.textContent = '↶ ' + (n === 2 ? 'Took back your move and the bot’s reply' : 'Took back your move') +
    (left === null ? '' : left ? ' · ' + left + ' left' : ' · that was the last one');
  return true;
}

function botStop() {
  botActive = false;
  botThinking = false;
  _botGameGen++;   // invalidate any in-flight botMakeMove
  if (typeof botPremoveReset === 'function') botPremoveReset(); // drop stale premove + stats
  clearGhostPieces();
  botGhostResponses = {};
  boardFlipped = false;
  viewFlip = false;   // new seat, so any view flip is spent
  var _bc = document.getElementById('board-col');
  if (_bc) _bc.classList.remove('board-flipped');
  // Phase 1: clear move history and clock baseline on stop
  botMoveHistory = [];
  botSanHistory  = [];
  botStartClockMs = null;
  botOppClockMs = null;
  // Reset mirror timing state
  botUserMoveTimestamps = [];
  botUserTurnStartMs = null;
  preferredOpeningActive = false;
  mainLineActive = false;
  lichessExplorerActive = false;
  _botPlyStates = [];
  sfCurrentSkillLevel = -1;
  // Reset player names
  lastBotMoveSource = '';
  lastBotMoveDetail = '';
  var nW = document.querySelector('#playerBoxW .player-name');
  var nB = document.querySelector('#playerBoxB .player-name');
  if (nW) nW.textContent = 'White';
  if (nB) nB.textContent = 'Black';

  const startBtn = document.getElementById('botStartBtn');
  const stopBtn  = document.getElementById('botStopBtn');
  const sideBtn  = document.getElementById('botSidebarBtn');
  if (startBtn) startBtn.textContent = '▶ Start Game vs Bot';
  if (stopBtn)  stopBtn.style.display = 'none';
  if (sideBtn)  { sideBtn.style.borderColor = ''; }
  document.getElementById('botStatus').textContent = '';
  // Hide the Resign/Draw row shown for bot games (MP manages it separately)
  var _gaEl2 = document.getElementById('gameActions');
  if (_gaEl2 && (typeof mpRoomId === 'undefined' || !mpRoomId)) _gaEl2.style.display = 'none';
  // Same reason as botStart: the pro column's idle actions come back now, not
  // whenever something else next happens to call proSync.
  if (typeof proSync === 'function') proSync();
}

// ── Save / Load bot config ───────────────────────────────────────────────────
// Collect the full bot configuration as a plain object. Split out of
// botSaveConfig so the session snapshot can persist the exact same shape the
// file export uses — a restored game must come back as the same opponent, not
// a default bot wearing its name.
function botCollectConfig(configName, botNameVal) {
  // Every DOM read here is guarded. The Maia rating slider (#maiaElo) was
  // replaced by the #maia3RatingBtns button row backed by maia3SelectedRating,
  // and the stale getElementById('maiaElo').value threw — which took out Save
  // Config entirely, not just this snapshot.
  const _num = (id, dflt) => {
    const el = document.getElementById(id);
    const v = el ? parseFloat(el.value) : NaN;
    return isNaN(v) ? dflt : v;
  };
  return {
    name: configName,
    botName: botNameVal || '',
    tab: botTab,
    maiaNet: (typeof botMaiaNet !== 'undefined') ? botMaiaNet : 'maia3',
    stockfish: {
      // `elo` is the value that matters now; `level` is written alongside it
      // only so a config saved here still opens in an older build.
      elo: _num('flounderElo', FLOUNDER_ELO_DEFAULT),
      level: _num('sfLevel', 8),
      pressureLevel: _num('sfPressureLevel', 4),
      temperature: _num('sfTemperature', 0)
    },
    maia: {
      elo: (typeof maia3SelectedRating !== 'undefined' && maia3SelectedRating)
        ? maia3SelectedRating : _num('maiaElo', 1200),
      temperature: _num('maia3Temp', _num('maiaTemp', 1.0))
    },
    hybrid: botHybridSlots,
    timePressure: botTimePressure,
    timeBehavior: botTimeBehavior,
    pace: _num('botPace', 40),
    playerColor: botPlayerColor,
    takebackLimit: botTakebackLimit,
    ghostPieces: !!(document.getElementById('cbGhostPieces') || {}).checked,
    premove: {
      enabled:      botPremoveEnabled,
      ratePct:      botPremoveRatePct,
      minPct:       botPremoveMinPct,
      onlyLowClock: botPremoveOnlyLowClock,
      oppClockSecs: botPremoveOppClockSecs,
      clockSecs:    botPremoveClockSecs,
      bustDelayMs:  botPremoveBustDelayMs
    },
    opening: {
      mode: botOpeningMode,
      config: botOpeningConfig,
      frequencyPct: botOpeningFrequencyPct
    },
    // Personality: the attractors, CP budget and custom controls set by the
    // Build-A-Bot panel. Without these a config records a bot's RATING but not
    // the bot — a restored or reloaded Hustler came back as a generic engine of
    // the same strength, which is the opposite of the point.
    personality: {
      attractorValues: (window._bcpAttractorValues && Object.keys(window._bcpAttractorValues).length)
        ? window._bcpAttractorValues : null,
      pieceValues:     (window._bcpPieceValues && Object.keys(window._bcpPieceValues).length)
        ? window._bcpPieceValues : null,
      cpBudget:        window._bcpCpBudget,
      hardFloorCp:     window._bcpCpHardFloor,
      customControls:  Array.isArray(window._bcpCustomControls) ? window._bcpCustomControls : [],
      hustlerTempMode: !!window._bcpHustlerTempMode,
      presetName:      window._bcpPresetName || '',
      minProbPct:      (typeof botMinProbPct !== 'undefined') ? botMinProbPct : null,
      dayLower:        (typeof botDayLower   !== 'undefined') ? botDayLower   : null,
      dayUpper:        (typeof botDayUpper   !== 'undefined') ? botDayUpper   : null,
      badDayMode:      (typeof botBadDayMode !== 'undefined') ? !!botBadDayMode : false,
      convictionPct:   (typeof botConvictionPct  !== 'undefined') ? botConvictionPct  : null,
      optimizePct:     (typeof botOptimizePct    !== 'undefined') ? botOptimizePct    : 0,
      blindConviction: (typeof botBlindConviction !== 'undefined') ? !!botBlindConviction : false,
      blindChoicePcts: (typeof botBlindChoicePcts !== 'undefined') ? botBlindChoicePcts.slice() : null,
      maiaTempValue:   (typeof botMaiaTempValue !== 'undefined') ? botMaiaTempValue : null,
      sfTempLevel:     (typeof botSfTempLevel   !== 'undefined') ? botSfTempLevel   : null,
      pressureDepth:   (typeof botPressureDepth !== 'undefined') ? botPressureDepth : null,
      deficitWeight:   (typeof botDeficitWeight !== 'undefined') ? botDeficitWeight : null,
      behavBlink:       !!botBehavBlink,
      behavReconsider:  !!botBehavReconsider,
      behavClockMirror: !!botBehavClockMirror,
      canFlag:          !!botCanFlag,
    }
  };
}

function botSaveConfig() {
  var botCustomName = document.getElementById('botNameInput');
  var configName = (botCustomName && botCustomName.value.trim()) || (botGenerateName() + ' — ' + new Date().toLocaleDateString());
  const config = botCollectConfig(configName, botCustomName ? botCustomName.value.trim() : '');
  const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'blundermind_bot_' + Date.now() + '.json';
  a.click();
}

// Apply a collected config object. Split out of botLoadConfig so the session
// restore can reuse the identical application path — one place decides what a
// config means, whether it came from a file or from the snapshot.
// The network behind a Maia engine (cfg.maiaNet). A saved or shared bot that
// does not say was built on Maia 3 and stays on it. A config with no Maia in
// it leaves the choice alone.
function botApplyMaiaNet(cfg) {
  const maiaEngine = typeof botTab !== 'undefined' && (botTab === 'maia3' || botTab === 'maia');
  if (!maiaEngine && !(cfg && (cfg.engine === 'hybrid' || cfg.tab === 'hybrid'))) return;
  botMaiaNet = (cfg && cfg.maiaNet === 'stoat' && maiaEngine) ? 'stoat' : 'maia3';
  window._botNetChosen = true;
  if (botMaiaNet === 'stoat' && typeof stoatInit === 'function') stoatInit();
}

function botApplyConfig(cfg) {
      if (cfg.botName !== undefined) {
        var ni = document.getElementById('botNameInput');
        if (ni) ni.value = cfg.botName || '';
      }
      // Guarded the same way as botCollectConfig: a renamed or absent control
      // must not abort the whole apply half-way through.
      var _setVal = function (id, v) { var e = document.getElementById(id); if (e) e.value = v; };
      var _setTxt = function (id, v) { var e = document.getElementById(id); if (e) e.textContent = v; };
      if (cfg.tab) botSetTab(cfg.tab);
      botApplyMaiaNet(cfg);
      if (cfg.stockfish) {
        // Configs saved before the rating dial existed carry only a 1-20 skill
        // level, so convert rather than dropping them onto the default.
        var _fElo = (cfg.stockfish.elo != null)
          ? cfg.stockfish.elo
          : flounderEloFromLegacyLevel(cfg.stockfish.level);
        _setVal('flounderElo', _fElo);
        _setTxt('flounderEloVal', _fElo);
        _setVal('sfPressureLevel', cfg.stockfish.pressureLevel || 4);
        _setTxt('sfPressureVal', cfg.stockfish.pressureLevel || 4);
        if (cfg.stockfish.temperature !== undefined) {
          _setVal('sfTemperature', cfg.stockfish.temperature);
          var td = document.getElementById('sfTempDesc');
          if (td) td.textContent = cfg.stockfish.temperature === 0 ? 'Always plays at selected level' : 'Varies: 50% target · 20% ±1 · 5% ±2';
        }
      }
      if (cfg.maia) {
        // Rating lives in maia3SelectedRating now, driven by the button row.
        if (cfg.maia.elo && typeof maia3SetRating === 'function') maia3SetRating(cfg.maia.elo);
        _setVal('maiaElo', cfg.maia.elo || 900);
        _setTxt('maiaEloVal', cfg.maia.elo || 900);
        var _mt = cfg.maia.temperature || 1.0;
        _setVal('maia3Temp', _mt);  _setTxt('maia3TempVal', _mt.toFixed(1));
        _setVal('maiaTemp', _mt);   _setTxt('maiaTempVal', _mt.toFixed(1));
      }
      if (cfg.hybrid) { botHybridSlots = cfg.hybrid; botRenderHybridSlots(); }
      if (cfg.timePressure) botSetTpBtn(cfg.timePressure);
      if (cfg.timeBehavior) botSetTimeBehavior(cfg.timeBehavior);
      if (cfg.pace) { _setVal('botPace', cfg.pace); _setTxt('botPaceVal', cfg.pace); }
      // Restore the personality. Only keys actually present are applied, so a
      // config written before this section existed leaves the live values alone
      // rather than blanking the bot into a default engine.
      if (cfg.personality) {
        var _pz = cfg.personality;
        if (_pz.attractorValues) window._bcpAttractorValues = _pz.attractorValues;
        if (_pz.pieceValues)     window._bcpPieceValues     = _pz.pieceValues;
        if (_pz.cpBudget    != null) window._bcpCpBudget    = _pz.cpBudget;
        if (_pz.hardFloorCp != null) window._bcpCpHardFloor = _pz.hardFloorCp;
        if (Array.isArray(_pz.customControls)) window._bcpCustomControls = _pz.customControls;
        window._bcpHustlerTempMode = !!_pz.hustlerTempMode;
        window._bcpPresetName = _pz.presetName || '';
        if (_pz.minProbPct != null) botMinProbPct = _pz.minProbPct;
        if (_pz.dayLower   != null) botDayLower   = _pz.dayLower;
        if (_pz.dayUpper   != null) botDayUpper   = _pz.dayUpper;
        botBadDayMode = !!_pz.badDayMode;
        if (_pz.convictionPct  != null) botConvictionPct  = _pz.convictionPct;
        botOptimizePct = botOptimizeFrom(_pz.optimizePct);
        botBlindConviction = !!_pz.blindConviction;
        if (_pz.blindChoicePcts) botBlindChoicePcts = blindChoicePctsFrom(_pz.blindChoicePcts);
        if (_pz.maiaTempValue != null && typeof botMaiaTempValue !== 'undefined') botMaiaTempValue = _pz.maiaTempValue;
        if (_pz.sfTempLevel   != null && typeof botSfTempLevel   !== 'undefined') botSfTempLevel   = _pz.sfTempLevel;
        if (_pz.pressureDepth != null) botPressureDepth = _pz.pressureDepth;
        if (_pz.deficitWeight != null) botDeficitWeight = _pz.deficitWeight;
        if (_pz.behavBlink       !== undefined) botBehavBlink       = !!_pz.behavBlink;
        if (_pz.behavReconsider  !== undefined) botBehavReconsider  = !!_pz.behavReconsider;
        if (_pz.behavClockMirror !== undefined) botBehavClockMirror = !!_pz.behavClockMirror;
        if (_pz.canFlag          !== undefined) botCanFlag          = !!_pz.canFlag;
      }
      if (cfg.playerColor) botSetPlayerColor(cfg.playerColor);
      if (cfg.takebackLimit != null && isFinite(+cfg.takebackLimit)) botTakebackLimit = Math.max(-1, Math.trunc(+cfg.takebackLimit));
      if (cfg.ghostPieces !== undefined) {
        var _gp = document.getElementById('cbGhostPieces');
        if (_gp) _gp.checked = cfg.ghostPieces;
      }
      if (cfg.premove) {
        botPremoveEnabled      = !!cfg.premove.enabled;
        botPremoveRatePct      = (cfg.premove.ratePct   != null) ? +cfg.premove.ratePct   : 80;
        botPremoveMinPct       = (cfg.premove.minPct    != null) ? +cfg.premove.minPct    : 95;
        botPremoveOnlyLowClock = !!cfg.premove.onlyLowClock;
        botPremoveOppClockSecs = (cfg.premove.oppClockSecs != null) ? +cfg.premove.oppClockSecs : 30;
        botPremoveClockSecs    = (cfg.premove.clockSecs != null) ? +cfg.premove.clockSecs : 30;
        botPremoveBustDelayMs  = (cfg.premove.bustDelayMs != null) ? +cfg.premove.bustDelayMs : 2000;
      }
      if (cfg.opening) {
        const _oc = cfg.opening.config || {};
        botOpeningConfig = Object.assign(botOpeningConfig, _oc);
        // A session saved before Repertoire and Main Line were separate stages
        // carries one mode per colour instead.
        ['White', 'Black'].forEach(function (C) {
          if (_oc['rep' + C] === undefined && _oc['mainLine' + C] === undefined && _oc['mode' + C] !== undefined) {
            const st = botOpeningStagesFromMode(_oc['mode' + C]);
            botOpeningConfig['rep' + C] = st.rep;
            botOpeningConfig['mainLine' + C] = st.mainLine;
          }
          delete botOpeningConfig['mode' + C];
        });
        // Migrate old loyalty/repertoire modes to unified 'preferred'
        const mode = cfg.opening.mode === 'loyalty' || cfg.opening.mode === 'repertoire'
          ? 'preferred' : (cfg.opening.mode || 'none');
        botSetOpeningMode(mode);
        if (botOpeningConfig.source) botSetOpeningSrc(botOpeningConfig.source);
        if (mode === 'preferred') { setTimeout(obRestorePreferredUI, 0); }
        if (cfg.opening.frequencyPct != null) {
          botOpeningFrequencyPct = cfg.opening.frequencyPct;
          var freqSlider = document.getElementById('obFreqSlider');
          var freqVal    = document.getElementById('obFreqVal');
          if (freqSlider) freqSlider.value = botOpeningFrequencyPct;
          if (freqVal)    freqVal.textContent = botOpeningFrequencyPct + '%';
        }
      }
}

function botLoadConfig(event) {
  const file = event.target.files[0]; if (!file) return;
  const reader = new FileReader();
  reader.onload = e => {
    try {
      const cfg = JSON.parse(e.target.result);
      botApplyConfig(cfg);
      document.getElementById('botStatus').textContent = '✓ Config loaded: ' + (cfg.name || 'unnamed');
      setTimeout(() => { document.getElementById('botStatus').textContent = ''; }, 3000);
    } catch(e) { alert('Could not parse config file.'); }
  };
  reader.readAsText(file);
  event.target.value = '';
}

// ── Init hybrid slots with one default ──────────────────────────────────────
botHybridSlots = [
  { type: 'sf', level: 8, weight: 75 },
  { type: 'maia', level: null, weight: 25 }
];
botRenderHybridSlots();

// The move-odds panel is display:none in the markup and only revealed by
// distUpdateVisibility(). That runs on shell switches and on new games, neither
// of which happens on an ordinary first load — so on the visualization board
// (the default) the panel stayed hidden until you toggled shells or started a
// game. Sync it once at start-up.
document.addEventListener('DOMContentLoaded', function () {
  if (typeof distUpdateVisibility === 'function') distUpdateVisibility();
});

// ── Landing page logic ───────────────────────────────────────────────────────
function landingDismiss() {
  // However they leave it — a card, the tour, Skip — the landing has now been
  // seen, and the next visit opens on the board.
  try { localStorage.setItem('bm_landingSeen', '1'); } catch (e) {}
  const overlay = document.getElementById('landingOverlay');
  if (!overlay) return;
  overlay.classList.add('fade-out');
  setTimeout(() => {
    overlay.style.display = 'none';
    // Home sits above the marker, so a standing challenge has to reappear once
    // the landing is out of the way again.
    if (typeof mpUpdateChallengeMarker === 'function') mpUpdateChallengeMarker();
  }, 420);
}

// Choose the board experience from the landing: Beginner (amateur) or Expert (pro).
// setShell persists bm_shell, so the choice is remembered for next visit.
function landingSetShell(shell) {
  const s = (shell === 'pro') ? 'pro' : 'amateur';
  if (typeof setShell === 'function') setShell(s);
  // setShell no-ops (and skips persisting) when already in that shell, so commit
  // the choice here too — this is also what marks the visitor as "returning".
  try { localStorage.setItem('bm_shell', s); } catch (e) {}
  _landingApplyShellStyle(s);
}

// Re-style the landing to match a shell: Expert = carbon/amber panel look,
// Beginner = the default blue look. Also syncs the selected toggle button.
function _landingApplyShellStyle(s) {
  const ov = document.getElementById('landingOverlay');
  if (ov) ov.classList.toggle('landing-expert', s === 'pro');
  document.querySelectorAll('.landing-shell-btn').forEach(b => {
    const on = b.dataset.shell === s;
    b.classList.toggle('sel', on);
    // These are role="radio", so the state has to be exposed, not just drawn.
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
}

// ── First-visit welcome — Visualization board ────────────────────────────────
// Shown over a LIVE board instead of the full-screen landing (see the resolver
// beside #bmWelcome for which domain gets which). It carries every entry point
// the landing had, so nothing is lost by not showing the landing first — and
// it adds the one that was missing: starting a game without opening the
// builder. The old #welcomeCard this replaces offered three options and no way
// to actually play, which is why it went back to being the landing.
//
// Deliberately NOT auto-tour. This panel already names every path through the
// product, and every button on it is someone choosing one; firing a tour
// anyway after they picked Explore would override a choice just made. Its lead
// button, "Overview · Getting Started", opens the page that describes both
// boards and offers a tour of each (bmOverviewOpen). The landing (Expert
// board) is a different front door and keeps its own auto-tour.

function bmWelcomeIsOpen() {
  const w = document.getElementById('bmWelcome');
  return !!w && !w.hidden && !w.classList.contains('fade-out');
}

function bmWelcomeDismiss() {
  // However they leave it, the welcome has now been seen. It is shown exactly
  // once ever — bm_shell already stores the only setting it asks about.
  try { localStorage.setItem('bm_welcomed', '1'); } catch (e) {}
  window.__bmWelcomeOpen = false;
  const w = document.getElementById('bmWelcome');
  const v = document.getElementById('bmWelcomeVeil');
  const wrap = document.getElementById('board-canvas-wrap');
  // Drop the lift immediately: it parks the board at z-index 4995, which must
  // not outlive the veil it was lifted above or it would sit over the panels.
  if (wrap) wrap.classList.remove('bmw-lift');
  if (!w || w.hidden) return;
  w.classList.add('fade-out');
  if (v) v.classList.add('fade-out');
  setTimeout(() => {
    if (w)  { w.hidden = true;  w.classList.remove('fade-out'); }
    if (v)  { v.hidden = true;  v.classList.remove('fade-out'); }
    // The challenge marker hides behind any full-screen greeting; bring it back.
    if (typeof mpUpdateChallengeMarker === 'function') mpUpdateChallengeMarker();
  }, 260);
}

function bmWelcomeChoose(mode) {
  if (!bmWelcomeIsOpen()) return;
  bmWelcomeDismiss();
  // Past the panel's own fade, so nothing opens underneath it.
  setTimeout(() => {
    if (mode === 'play') {
      // The whole point of the primary button: play the opponent the quick
      // block is already holding (Stockfish 1 on a first visit) without the
      // builder ever appearing.
      if (typeof quickBotStart === 'function') quickBotStart();
    } else if (mode === 'bot') {
      if (typeof openBotModal === 'function') openBotModal();
    } else if (mode === 'mp') {
      if (typeof openPanel === 'function') openPanel('mpPanel');
    } else if (mode === 'pgn') {
      const el = document.getElementById('pgnFileInput');
      if (el) el.click();
    }
    // 'solo' just dismisses — the board is already set up and ready.
  }, 280);
}

// The opponent select inside the panel. Everything except "Open Bot-Builder…"
// is a plain quick-start change and leaves the panel up, because the visitor is
// still choosing who to play; the builder is a destination, so it dismisses.
function bmWelcomeBotPick(v) {
  if (v === 'builder') { bmWelcomeChoose('bot'); return; }
  if (typeof quickBotPick === 'function') quickBotPick(v);
}

function bmWelcomeLoadBotConfig(event) {
  if (typeof botLoadConfig === 'function') botLoadConfig(event);
  bmWelcomeDismiss();
  setTimeout(() => { if (typeof openPanel === 'function') openPanel('botPanel'); }, 300);
}

function bmWelcomeInit() {
  if (!window.__bmWelcomeOpen || !bmWelcomeIsOpen()) return;
  // Lift the board above the veil so it stays at full contrast while the rest
  // of the page — the sidebar's overlay toggles above all — recedes.
  const wrap = document.getElementById('board-canvas-wrap');
  if (wrap) wrap.classList.add('bmw-lift');
  // Paint the mirrored selects from the live bot config.
  if (typeof quickBotSync === 'function') quickBotSync();
  // Touching the board is a decision too: it means "let me look at this".
  const cv = document.getElementById('cv');
  if (cv) {
    const go = () => { if (bmWelcomeIsOpen()) bmWelcomeChoose('solo'); };
    cv.addEventListener('mousedown',  go, { once: true, capture: true });
    cv.addEventListener('touchstart', go, { once: true, capture: true, passive: true });
  }
  // Esc leaves it the same way the ✕ does.
  document.addEventListener('keydown', function onEsc(e) {
    if (e.key !== 'Escape') return;
    if (!bmWelcomeIsOpen()) { document.removeEventListener('keydown', onEsc); return; }
    bmWelcomeChoose('solo');
    document.removeEventListener('keydown', onEsc);
  });
  // Focus the primary action (the Overview) so keyboard and screen-reader
  // users land on it.
  const lead = document.querySelector('#bmWelcome .bmw-ov');
  if (lead) setTimeout(() => { try { lead.focus({ preventScroll: true }); } catch (e) {} }, 60);
}
document.addEventListener('DOMContentLoaded', bmWelcomeInit);

// Re-open the landing (Home), styled for the currently active shell.
function landingShow() {
  const ov = document.getElementById('landingOverlay');
  if (!ov) return;
  // An explicit display, because the stylesheet now hides the overlay by
  // default (it is no longer the entry point). Block, not flex: .landing-inner
  // does the centring and the overlay itself is a plain scroll container.
  ov.style.display = 'block';
  // force reflow so the fade-in transition re-runs after removing fade-out
  void ov.offsetWidth;
  ov.classList.remove('fade-out');
  _landingApplyShellStyle((typeof proMode !== 'undefined' && proMode) ? 'pro' : 'amateur');
}

function landingChoose(mode) {
  // Commit the current shell so returning visitors skip the landing next time.
  try {
    localStorage.setItem('bm_shell', (typeof proMode !== 'undefined' && proMode) ? 'pro' : 'amateur');
  } catch (e) {}
  landingDismiss();
  setTimeout(() => {
    if (mode === 'bot') {
      openBotModal();
    } else if (mode === 'mp') {
      openPanel('mpPanel');
    } else if (mode === 'pgn') {
      document.getElementById('pgnFileInput').click();
    }
    // 'solo' just dismisses — board is already set up and ready
  }, 300);
  // First time landing on the board, auto-start the guided tour (once per shell).
  if (mode === 'solo' && typeof maybeAutoTour === 'function') {
    setTimeout(maybeAutoTour, 700);
  }
}

// ── Overview — the orientation page on both front doors ─────────────────────
// Opened from the landing's Overview button and the welcome panel's Overview
// link, over whichever of the two is up; closing it goes back there. It
// replaced starting a tour from those doors: the board overlays and the bot
// builder are separate skills, and a first-time visitor needs to know what the
// two boards are before a tour of either one means anything. Both tours are on
// the page itself.
function bmOverviewIsOpen() {
  const o = document.getElementById('bmOverview');
  return !!o && !o.hidden;
}

function bmOverviewOpen() {
  const o = document.getElementById('bmOverview');
  if (!o) return;
  // Match the door underneath: carbon over the Expert landing, otherwise the
  // theme, with bright accent text when the theme is a dark one.
  const lov = document.getElementById('landingOverlay');
  const overExpert = !!lov && lov.style.display !== 'none' && lov.classList.contains('landing-expert');
  let dark = false;
  try { dark = !_isLightTheme(BG_THEMES[currentBgTheme] || BG_THEMES.navy); } catch (e) {}
  o.classList.toggle('bmo-expert', overExpert);
  o.classList.toggle('bmo-dark', !overExpert && dark);
  o.hidden = false;
  o.scrollTop = 0;
  const go = o.querySelector('.bmo-go');
  if (go) setTimeout(() => { try { go.focus({ preventScroll: true }); } catch (e) {} }, 60);
}

function bmOverviewClose() {
  const o = document.getElementById('bmOverview');
  if (o) o.hidden = true;
}

// Esc closes the Overview and only the Overview. Capture phase on window, so
// it runs before the welcome panel's own Esc listener on document — which
// would otherwise take the same keypress as "dismiss the welcome too".
window.addEventListener('keydown', function (e) {
  if (e.key !== 'Escape' || !bmOverviewIsOpen()) return;
  e.stopImmediatePropagation();
  bmOverviewClose();
}, true);

// Every way out of the page leaves the front door too, whichever one it was:
//   'blundermind' → the Visualization board,
//   'builder'     → the Bot Builder, over the Expert (pro) board,
//   'tour-board'  → the Visualization board's tour,
//   'tour-pro'    → the Expert (pro) board's tour.
// There is deliberately no way onto the bare pro board: by itself it is a
// plain board that explains nothing. The builder runs its own tour the first
// time it opens, and the pro board tour's outro offers the builder tour too.
function bmOverviewGo(dest) {
  bmOverviewClose();
  if (bmWelcomeIsOpen()) bmWelcomeDismiss();
  if (dest === 'tour-board' || dest === 'tour-pro') {
    landingStartTour(dest === 'tour-pro' ? 'pro' : 'board');
    return;
  }
  const builder = (dest === 'builder');
  landingSetShell(builder ? 'pro' : 'amateur');
  const lov = document.getElementById('landingOverlay');
  const fromLanding = !!lov && lov.style.display !== 'none';
  if (fromLanding) landingDismiss();
  // Past whichever door's fade-out (landing 420ms, welcome 260ms), so the
  // builder does not open underneath it.
  if (builder) setTimeout(function () { openBotModal(); }, fromLanding ? 440 : 280);
}

// Leave the landing, show the board this tour is about, then start on its
// first step: 'board' tours the Visualization board, 'pro' the Expert board.
// TOURS.pro points at chrome that only exists in pro mode, so the shell has to
// switch before startTour() filters the steps.
//
// This used to keep the landing up and open with a step explaining the board
// choice. However well that reads on paper, in use it looks like the tour
// never started — you press "tour of the visualization board" and you are
// still staring at the landing page you just chose to leave. Raising the tour
// above the landing made the panel visible but did not fix the impression,
// because the landing is still what fills the screen.
function landingStartTour(which) {
  if (typeof landingSetShell === 'function') landingSetShell(which === 'pro' ? 'pro' : 'amateur');
  landingDismiss();
  // Past the landing's 420ms fade, so the tour opens on the board itself.
  setTimeout(function () {
    if (typeof startTour === 'function') startTour();
  }, 460);
}

// Force the panel's own tour. openBotModal() also sends botTourAuto, which the
// panel ignores once the visitor has seen it — this one was asked for, so it
// takes a message the panel never suppresses.
function startBotTour() {
  setTimeout(function () {
    try {
      const f = document.getElementById('botModalFrame');
      if (f && f.contentWindow) f.contentWindow.postMessage({ type: 'botTourForce' }, location.origin);
    } catch (e) {}
  }, 620);
}

function landingLoadBotConfig(event) {
  botLoadConfig(event);
  landingDismiss();
  setTimeout(() => openPanel('botPanel'), 350);
}

// Clicking anywhere on the app area behind the overlay also dismisses it
document.addEventListener('DOMContentLoaded', () => {
  // Detect if running on server (vs local file) and update multiplayer UI
  const isServer = location.protocol !== 'file:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1';
  const mpNote = document.getElementById('mpServerNote');
  const mpCard = document.querySelector('.landing-card[onclick*="mp"]');
  if (isServer) {
    if (mpNote) {
      mpNote.style.background = 'rgba(34,168,90,0.08)';
      mpNote.style.borderColor = 'rgba(34,168,90,0.25)';
      mpNote.innerHTML = '✅ Server connected — multiplayer is available.';
    }
    // Check for ?join= invite link in URL
    mpCheckInviteUrl();
  } else {
    // Running locally — dim the multiplayer entry points and say why (the
    // deployed site never hits this branch). The welcome panel needs the same
    // treatment as the landing card: it offers the same unavailable thing.
    const mpOpt = document.getElementById('bmwMpOpt');
    if (mpOpt) {
      mpOpt.style.opacity = '0.55';
      mpOpt.title = 'Multiplayer requires the deployed server';
      const d = mpOpt.querySelector('.bmw-d');
      if (d) { d.textContent = 'Unavailable locally'; d.style.color = '#c06060'; d.style.fontStyle = 'italic'; }
    }
    if (mpCard) {
      mpCard.style.opacity = '0.55';
      mpCard.title = 'Multiplayer requires the deployed server';
      // Say it in the call-to-action rather than adding an element. The phone
      // layout is a grid with a named area per child; anything extra gets
      // auto-placed into the 36px icon column and wraps to one word per line.
      var mpGo = mpCard.querySelector('.landing-card-go');
      if (mpGo) {
        mpGo.textContent = 'Unavailable locally';
        mpGo.style.background = 'transparent';
        mpGo.style.color = '#c06060';
        mpGo.style.fontStyle = 'italic';
      }
    }
  }
  // Touching the board while the LANDING is up means the same as pressing
  // Solo. The welcome panel has its own equivalent handler in bmWelcomeInit(),
  // so this one stays scoped to the landing and the two never both fire.
  const cv3 = document.getElementById('cv');
  if (cv3) cv3.addEventListener('click', () => {
    const overlay = document.getElementById('landingOverlay');
    if (overlay && overlay.style.display !== 'none' && !overlay.classList.contains('fade-out')) {
      landingChoose('solo');
    }
  }, { once: true });
});


// ── Maia move-distribution panel (Expert board) ───────────────────────────────
// Retrospective: after each move, show the odds Maia (at a fixed 1500 reference)
// gave every option from the position the move was played in, with the played
// move highlighted. Descriptive, never normative — no eval/good-bad framing.
// Lazy: the extra inference runs only while the panel is expanded. Hidden in
// 2-player online games (same rationale as ghost replies).
let _distExpanded = false;
let _distPreMove  = null;  // { board, turn, castling, epSq, fen } snapshot before last move
let _distLastUci  = null;  // uci of the move just played (may be outside Maia's top set)
let _distSeq      = 0;     // guards against a stale async render overwriting a newer one
// Game review keeps its own copy of who was who, because entering review calls
// botStop() — botActive/botPlayerColor are gone by the time the panel reads
// them, and without this every reviewed move is labelled "Last move" and read
// at the fallback 1500 even when the game was against a Maia 1900.
// { rating: '1900'|null, human: 'w'|'b'|null }
let _distReviewCtx = null;

// Visualization board only. This used to be Expert-board only, which had it
// backwards on both counts: the Expert board's promise is a clean tournament
// view, and this is the one piece of coaching chrome in a column that is
// otherwise clocks, notation and game actions. Meanwhile everything on the
// visualization board exists to show you what you did not see — and this is
// the only instrument that closes that loop AFTER the move, which is exactly
// where it belongs. Being retrospective, it also cannot pick your move for you.
// Still off in multiplayer, where engine input undercuts human-vs-human play.
// A review is the exception on the Expert board (Nov 2026, Ben): the game is
// over, so the odds cannot help anyone play, and stepping through them move
// by move is what the review is for.
function _distApplicable() {
  const pro  = (typeof proMode  !== 'undefined' && proMode);
  const inMp = (typeof mpRoomId !== 'undefined' && mpRoomId);
  const rev  = (typeof inReplay !== 'undefined' && inReplay);
  return (!pro || rev) && !inMp;
}

// Which Maia rating the odds are read at.
//
// A fixed 1500 answered a question nobody asked when you are playing a 2200:
// the odds that matter are the ones your ACTUAL opponent was drawing from. So
// when the opponent is Maia-based, use its rating; fall back to 1500 for solo
// exploration and for Stockfish opponents, which have no human rating band.
function _distRefRating() {
  try {
    // In review the live bot is already stopped; _distReviewCtx is the same
    // answer, captured before it was.
    if (_distReviewCtx && _distReviewCtx.rating) return String(_distReviewCtx.rating);
    if (typeof botActive !== 'undefined' && botActive) {
      const tab = (typeof botTab !== 'undefined') ? botTab : '';
      if ((tab === 'maia3' || tab === 'maia' || tab === 'lcmaia' || tab === 'hybrid') &&
          typeof maia3SelectedRating !== 'undefined' && maia3SelectedRating) {
        return String(maia3SelectedRating);
      }
    }
  } catch (e) {}
  return '1500';
}

// Who actually made the move being shown. distCapturePreMove runs before the
// board mutates, so _distPreMove.turn is the side that moved. The panel used to
// say "You played" unconditionally — but it captures on EVERY move including
// the bot's reply, so in a bot game the move on screen is usually the bot's.
function _distMoverLabel() {
  const mover = _distPreMove ? _distPreMove.turn : null;
  if (!mover) return 'Last move';
  if (_distReviewCtx && _distReviewCtx.human) {
    return mover === _distReviewCtx.human ? 'You played' : 'Opponent played';
  }
  if (typeof botActive !== 'undefined' && botActive && typeof botPlayerColor !== 'undefined') {
    const human = botPlayerColor === 'white' ? 'w' : 'b';
    return mover === human ? 'You played' : 'Bot played';
  }
  // Stepping a loaded PGN: no seat to speak of, so name the side that moved.
  if (typeof inReplay !== 'undefined' && inReplay) {
    return (mover === 'w' ? 'White' : 'Black') + ' played';
  }
  return 'Last move';   // solo exploration: both sides are the user
}

function distUpdateVisibility() {
  const panel = document.getElementById('distPanel');
  if (panel) panel.style.display = _distApplicable() ? 'flex' : 'none';
  distPlace();
}

// Where the panel sits. Under the board's game rows while playing; in a review
// (Nov 2026, Ben), directly under the review controls, on both boards and
// every width, so stepping through the game and reading the odds happen in
// one place. It used to be lifted to the top of the side column on a desktop
// review. body.dist-review is what moves it (CSS order) and what resizeBoard
// reads to leave room for it, so the board shrinks instead of the clock under
// the panel going below the fold.
function distPlace() {
  const want = typeof inReplay !== 'undefined' && inReplay && _distApplicable();
  if (document.body.classList.contains('dist-review') === want) return;
  document.body.classList.toggle('dist-review', want);
  if (typeof resizeBoard === 'function') resizeBoard();
}

// Starting a review opens the panel, because the odds are most of what a
// review is for, and a collapsed header reading "MAIA MOVE ODDS ▼" was easy
// to scroll straight past. If it was closed before, it closes again when the
// review ends, so the next game looks the way the player left it.
let _distAutoOpened = false;
function distOpenForReview() {
  if (!_distApplicable()) return;
  distPlace();
  if (!_distExpanded) { distToggle(); _distAutoOpened = true; }
}
function distEndReview() {
  if (_distAutoOpened && _distExpanded) distToggle();
  _distAutoOpened = false;
  distPlace();
}

// Snapshot the position BEFORE a move is applied (called from executeMove pre-mutation).
function distCapturePreMove(from, to, promo) {
  if (!_distApplicable()) { _distPreMove = null; _distLastUci = null; return; }
  try {
    const fullmove = Math.floor((typeof gameMovesAlgebraic !== 'undefined' ? gameMovesAlgebraic.length : 0) / 2) + 1;
    const half     = (typeof halfmoveClock !== 'undefined') ? halfmoveClock : 0;
    _distPreMove = {
      board: {...board}, turn: turn, castling: {...castling}, epSq: epSq,
      fen: boardToFen(board, turn, castling, epSq, half, fullmove),
    };
    _distLastUci = sqToUci(from, to, promo ? String(promo).toLowerCase() : null);
  } catch (e) { _distPreMove = null; _distLastUci = null; }
}

// ── Game review ───────────────────────────────────────────────────────────────
// Stepping a finished game asks exactly the question this panel answers, one
// move at a time: at THIS position, what were the odds on the move that was
// actually played? rebuildToReplayIdx already walks the game from its base
// position, so it hands over the state it passed through on the way — no
// second reconstruction here.
//
// Called with the position BEFORE replayMoves[replayIdx-1] and that move's
// uci; or with (null, null) at move 0, where there is no played move yet.
function distSetReplayPos(snapshot, uci) {
  if (!_distApplicable()) { _distPreMove = null; _distLastUci = null; return; }
  _distPreMove = snapshot || null;
  _distLastUci = snapshot ? uci : null;
  _distSeq++;                       // abandon any inference for the old position
  distUpdateVisibility();
  if (_distExpanded) distRefresh();
}

// Remember who the reviewer was playing, and at what rating, before entering
// review tears the bot context down. Both may be null (loaded PGN).
function distSetReviewCtx(rating, humanColor) {
  _distReviewCtx = (rating || humanColor)
    ? { rating: rating || null, human: humanColor || null }
    : null;
}

// After a move completes: keep visibility in sync and refresh if the panel is open.
function distOnMoveComplete() {
  distUpdateVisibility();
  if (_distApplicable() && _distExpanded) distRefresh();
}

// New game — drop any stale distribution.
function distReset() {
  _distPreMove = null; _distLastUci = null; _distReviewCtx = null;
  distUpdateVisibility();
  if (_distExpanded) distRefresh();
}

function distToggle() {
  _distExpanded = !_distExpanded;
  const body = document.getElementById('distBody');
  const chev = document.getElementById('distChevron');
  if (body) body.style.display = _distExpanded ? 'flex' : 'none';
  if (chev) chev.style.transform = _distExpanded ? 'rotate(180deg)' : '';
  // In a review the board is sized around the panel: give back the room when
  // it folds, take it again when it opens.
  if (document.body.classList.contains('dist-review') && typeof resizeBoard === 'function') resizeBoard();
  if (_distExpanded) distRefresh();
}

async function distRefresh() {
  const rows = document.getElementById('distRows');
  const hint = document.getElementById('distHint');
  const tag  = document.getElementById('distEntropyTag');
  if (!rows) return;
  if (tag) tag.style.display = 'none';
  if (!_distPreMove) {
    rows.innerHTML = '';
    if (hint) hint.textContent = (typeof inReplay !== 'undefined' && inReplay)
      ? 'Step forward to see the odds Maia gave each option here.'
      : 'Make a move to see the odds Maia gave each option here.';
    return;
  }
  // Maia model required — nudge a cache/init load if it isn't up yet.
  if (typeof _maiaReady === 'undefined' || !_maiaReady) {
    if (typeof maiaInit === 'function' && (typeof _maiaWorker === 'undefined' || !_maiaWorker)) {
      try { maiaInit(); if (typeof _maiaLoadMappings === 'function') _maiaLoadMappings(); } catch (e) {}
    }
    rows.innerHTML = '';
    if (hint) hint.innerHTML = 'Maia 3 model not loaded — <a href="#" onclick="if(typeof maiaDownloadModel===\'function\')maiaDownloadModel();return false;" style="color:#c8922a;">download it</a> to see move odds.';
    return;
  }
  const seq = ++_distSeq;
  if (hint) hint.textContent = 'Reading Maia…';
  // Read at the opponent's own rating when that opponent is Maia — see
  // _distRefRating. The caption names the rating so it is never a guess.
  let probs = null;
  try {
    const saved = lcSelectedRating; lcSelectedRating = _distRefRating();
    probs = await maia3GetMoveProbs(_distPreMove.fen);
    lcSelectedRating = saved;
  } catch (e) { probs = null; }
  if (seq !== _distSeq) return; // superseded by a newer refresh
  if (!probs || !Object.keys(probs).length) {
    rows.innerHTML = '';
    if (hint) hint.textContent = 'No Maia distribution for this position.';
    return;
  }
  distRender(probs);
}

function _distUciToSan(uci) {
  try {
    const mv = uciToSq(uci);
    if (!mv || !_distPreMove) return uci;
    return moveToSAN(mv.from, mv.to, mv.promo || null, _distPreMove.board, _distPreMove.epSq, _distPreMove.castling);
  } catch (e) { return uci; }
}

function distRender(probs) {
  const rows = document.getElementById('distRows');
  const hint = document.getElementById('distHint');
  const tag  = document.getElementById('distEntropyTag');
  if (!rows) return;
  const entries = Object.entries(probs).sort((a, b) => b[1] - a[1]);
  const TOP  = 5;
  const top  = entries.slice(0, TOP);
  const rest = entries.slice(TOP);
  const maxP = top.length ? top[0][1] : 1;
  const playedEntry   = _distLastUci ? entries.find(([u]) => u === _distLastUci) : null;
  const playedInTop   = playedEntry && top.some(([u]) => u === _distLastUci);
  const pctTxt = p => { const n = Math.round(p * 100); return (n < 1 ? '<1' : n) + '%'; };
  const html = [];
  const addRow = (uci, p, played, faint) => {
    const w = Math.max(2, Math.round(p / maxP * 100));
    html.push(
      '<div class="dist-row' + (played ? ' played' : '') + '">' +
        '<span class="dist-move"' + (faint ? ' style="opacity:0.6;"' : '') + '>' + _distUciToSan(uci) + '</span>' +
        '<span class="dist-bar-wrap"><span class="dist-bar" style="width:' + w + '%' + (faint ? ';opacity:0.5' : '') + '"></span></span>' +
        '<span class="dist-pct">' + pctTxt(p) + '</span>' +
      '</div>');
  };
  top.forEach(([u, p]) => addRow(u, p, u === _distLastUci, false));
  if (rest.length) {
    const otherP = rest.reduce((s, [, p]) => s + p, 0);
    const w = Math.max(2, Math.round(otherP / maxP * 100));
    html.push(
      '<div class="dist-row"><span class="dist-move" style="opacity:0.6;">other</span>' +
      '<span class="dist-bar-wrap"><span class="dist-bar" style="width:' + w + '%;opacity:0.5"></span></span>' +
      '<span class="dist-pct">' + pctTxt(otherP) + '</span></div>');
  }
  // Played move outside the top set — show it explicitly so the move that was
  // actually played always appears, however unlikely Maia thought it was.
  if (playedEntry && !playedInTop) addRow(playedEntry[0], playedEntry[1], true, false);
  rows.innerHTML = html.join('');
  // Descriptive caption.
  if (hint) {
    if (playedEntry) {
      hint.textContent = _distMoverLabel() + ' ' + _distUciToSan(playedEntry[0]) + ' — ' +
        pctTxt(playedEntry[1]) + ' of Maia ' + _distRefRating() + ' moves here.';
    } else if (_distLastUci) {
      hint.textContent = _distMoverLabel() + ' a move below Maia ' + _distRefRating() +
        '’s considered options here (<0.1%).';
    } else {
      hint.textContent = '';
    }
  }
  // Optional entropy tag (bits): 0 = one forced move, higher = many live options.
  if (tag) {
    const ent = (typeof positionEntropy === 'function') ? positionEntropy(probs) : null;
    const label = (ent == null) ? '' : (ent < 1.0 ? 'forced' : ent > 2.8 ? 'wide open' : '');
    if (label) { tag.textContent = label; tag.style.display = ''; }
    else tag.style.display = 'none';
  }
}

// Donate JS stubs (functionality temporarily disabled)
function toggleHaikuBox() {
  var box = document.getElementById('haikuBox');
  if (box) box.style.display = box.style.display === 'none' ? '' : 'none';
}
function submitHaiku() {
  var txt = document.getElementById('donateHaiku');
  if (!txt || !txt.value.trim()) return;
  if (typeof _stoat !== 'undefined' && _stoat.egg && /stoat/i.test(txt.value)) {
    var note = document.getElementById('haikuThanks');
    stoatFound().then(function (ok) {
      if (!note) return;
      note.style.display = '';
      note.innerHTML = ok
        ? 'You found Stoat. It is now your bot\u2019s model, and it <a href="/variants" style="color:inherit;">plays nine variants here</a>.'
        : 'Stoat did not answer. Try again.';
      if (ok) txt.value = '';
    });
    return;
  }
  window.open('mailto:?subject=Blundermind%20Haiku&body=' + encodeURIComponent(txt.value));
  txt.value = '';
}

/* Ko-fi URL: update href in donate panel HTML to your actual ko-fi.com page */

/* ═══════════════════════════════════════════════════════════════
   BOT CONTROL PANEL MODAL
═══════════════════════════════════════════════════════════════ */
function openBotModal() {
  // The builder edits the player's own bot, which puzzles have borrowed.
  if (typeof pzLeave === 'function') pzLeave();
  const modal = document.getElementById('botModal');
  if (modal) modal.style.display = 'block';
  // Ensure Maia worker is running so it can detect the cached model in IndexedDB.
  // Without this, _maiaStatus stays 'idle' forever when the new bot-control-panel
  // modal is used (the old botSetTab path that called maiaInit is never reached).
  if (!_maiaWorker) {
    maiaInit();
    _maiaLoadMappings();
  }
  // Push current Maia status to the panel; small delay so iframe scripts are ready.
  // _maiaUpdateStatusUI() will send follow-up pushes as the worker reports back.
  setTimeout(function() {
    try {
      var frame = document.getElementById('botModalFrame');
      if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage({
          type: 'maiaStatus', status: _maiaStatus || 'idle',
          ready: _maiaReady, progress: _maiaProgress || 0
        }, location.origin);
        if (typeof botPushNetsToPanel === 'function') botPushNetsToPanel();
        frame.contentWindow.postMessage({ type: 'botTourAuto' }, location.origin);
        // Whether this tab hosts a Lichess bot (its Start becomes an update).
        if (typeof _lbPushState === 'function') _lbPushState();
        // A restored last bot (_panelPushConfig): same once-only repeat, and
        // before the quick pick, which is applied on top of it.
        if (window._panelPendingConfig) {
          const pc = window._panelPendingConfig;
          window._panelPendingConfig = null;
          frame.contentWindow.postMessage({ type: 'loadConfig', config: pc }, location.origin);
        }
        // A quick-block pick made before the iframe was ready: repeat it once,
        // then forget it, so an edit made in here is not overwritten the next
        // time the panel opens.
        if (window._quickBotPanelPick) {
          const qp = window._quickBotPanelPick;
          window._quickBotPanelPick = null;
          frame.contentWindow.postMessage({ type: 'quickPick', engine: qp.engine, elo: qp.elo }, location.origin);
        }
        // Push current palette so the panel always matches the app's active BG theme.
        if (typeof _syncPanelTheme === 'function') {
          const t = (typeof BG_THEMES !== 'undefined' && typeof currentBgTheme !== 'undefined')
            ? (BG_THEMES[currentBgTheme] || BG_THEMES.navy) : null;
          if (t) _syncPanelTheme(t);
        }
      }
    } catch(e) {}
  }, 120);
}
function closeBotModal() {
  const modal = document.getElementById('botModal');
  if (modal) modal.style.display = 'none';
}

// Pick the band BUTTON a continuous Elo belongs to. The bands are floors, not
// points — the 1600 button plays 1600-1799 games, and 400 covers everything
// below 1000 — so this snaps DOWN into the band that CONTAINS the rating.
// Snapping to the nearest one instead answered a 1550 bot with 1600-1799 games:
// a band it does not belong to, and one it can only have reached by rounding up
// out of its own. Same floor-vs-nearest distinction lcRatingParam makes on the
// wire; this is the UI half of it.
function _snapToLcBand(elo) {
  const bands = [400, 1000, 1200, 1400, 1600, 1800, 2000, 2200];
  let band = bands[0];
  for (const b of bands) if (elo >= b) band = b;
  return String(band);
}

window.addEventListener('message', function(e) {
  // Only accept config from our own origin (the bot-control-panel iframe) —
  // a page embedding this site must not be able to inject bot configs.
  if (e.origin !== location.origin) return;
  if (!e.data) return;
  // Appearance controls inside the bot panel drive the app-wide settings
  if (e.data.type === 'setAppearance') {
    if (e.data.bg && BG_THEMES[e.data.bg]) applyBgTheme(e.data.bg);           // re-pushes vars
    if (e.data.board && BOARD_THEMES[e.data.board]) applyBoardTheme(e.data.board);
    if (e.data.pieces) setPieceSet(e.data.pieces);
    if (e.data.shell && typeof setShell === 'function') setShell(e.data.shell === 'pro' ? 'pro' : 'amateur');
    return;
  }
  if (e.data.type === 'formatChanged') {
    if (typeof applyFormat === 'function') applyFormat(e.data.format, true);  // true = no echo back
    return;
  }
  // The bot tour finished and the visitor chose the board tour. Close the panel
  // first — the overlay tour measures elements behind it.
  if (e.data.type === 'startBoardTour') {
    closeBotModal();
    // The panel names which board it wants. Switch shells before starting:
    // TOURS.pro targets chrome that only exists in pro mode, and startTour()
    // drops steps whose targets aren't visible.
    if (e.data.shell && typeof setShell === 'function') {
      setShell(e.data.shell === 'pro' ? 'pro' : 'amateur');
    }
    setTimeout(function () { if (typeof startTour === 'function') startTour(); }, 440);
    return;
  }
  if (e.data.type !== 'botConfig') return;
  // A tab hosting the Lichess bot: the builder's bot is for the next game,
  // never this one (lichessUpdateBot).
  if (typeof lichessHosting === 'function' && lichessHosting()) { lichessUpdateBot(e.data); return; }
  botApplyPanelConfig(e.data, !!e.data._applyOnly);
});

// Apply a config in the builder's format — from the builder's Start, a shared
// link, or the last bot played (bmLastBotRestore). `applyOnly` sets the bot up
// without starting a game; `opts.keepModal` leaves the builder open (a Lichess
// game starting under it).
function botApplyPanelConfig(cfg, applyOnly, opts) {
  // Keep the applied config so the pro board's "Save bot" can export it later
  window._lastAppliedBotConfig = cfg;
  // The builder's config names its own engine and rating, so any quick-block
  // pick made before it is spent (see bmLastBotSave).
  window._quickBotLastPick = null;

  // Carry the bot's name across, the way the file-load path already does in
  // botApplyConfig. Without this the two apply paths disagreed: a bot opened
  // from a .json kept its name, while the same bot arriving from the panel (or
  // from a share link, which lands here too) lost it — botGenerateName() then
  // invented one, so the quick-start selector would offer "Custom Maia 1500"
  // for a bot everything else on screen calls "Café Entropy".
  if (cfg.botName !== undefined) {
    var _ni = document.getElementById('botNameInput');
    if (_ni) _ni.value = cfg.botName || '';
  }

  // Engine tab
  const engineMap = { maia3: 'maia3', stockfish: 'sf', hybrid: 'hybrid', lcsf: 'lcsf', lcmaia: 'maia' };
  botSetTab(engineMap[cfg.engine] || 'sf');
  botApplyMaiaNet(cfg);

  // Player color (resolved in botStart if 'random').
  //
  // This used to assign botPlayerColor directly — which botStart then threw
  // away. botStart reads botColorPref in preference to botPlayerColor, and
  // botColorPref was still 'random' from page load, so it re-rolled the colour
  // the builder had just been told to play: a bot built as Black started as
  // White about half the time, and the quick-start colour select went on
  // reading "Random" while the board did something else.
  //
  // botSetPlayerColor is the one function that sets BOTH variables and
  // repaints every mirror of the choice (the pcolor buttons, the sidebar
  // select, the welcome panel's), so the controls agree with what Start will
  // actually deal. It maps anything unrecognised to 'random' on its own.
  botSetPlayerColor(cfg.color || 'random');
  // Standard chess or Chess960, chosen beside the colour in the builder.
  botSetVariant(cfg.variant || 'standard');

  // Time control — build a 'custom' entry so clockInit() finds a valid key
  if (cfg.tcTime > 0) {
    TIME_CONTROLS.custom = {
      label:       cfg.tcTime + '+' + (cfg.tcInc || 0),
      time:        cfg.tcTime * 60,
      inc:         cfg.tcInc || 0,
      bonusSecs:   (cfg.tcBonus || 0) * 60,
      bonusAtMove: cfg.tcBonusAtMove || 0,
      incFromMove: cfg.tcIncFromMove || 1
    };
    botSelectedTC = 'custom';
  } else {
    botSelectedTC = 'untimed';
  }

  // Flounder rating. The builder sends `flounderElo` directly; older panels
  // (and older share links) send a 1–10 pip level, which doubles into the old
  // 1–20 scale and then converts through the same legacy map as saved configs.
  const sfLvl20 = Math.min(20, Math.max(1, (cfg.sfLevel || 5) * 2));
  const fElo = (cfg.flounderElo != null) ? Math.max(FLOUNDER_ELO_MIN,
                 Math.min(FLOUNDER_ELO_MAX, Math.round(cfg.flounderElo)))
             : flounderEloFromLegacyLevel(sfLvl20);
  var fEloEl = document.getElementById('flounderElo');
  if (fEloEl) {
    fEloEl.value = fElo;
    var fEloOut = document.getElementById('flounderEloVal');
    if (fEloOut) fEloOut.textContent = fElo;
  }
  var pressLvl = Math.max(1, sfLvl20 - 4);
  var pressEl = document.getElementById('sfPressureLevel');
  if (pressEl) { pressEl.value = pressLvl; document.getElementById('sfPressureVal').textContent = pressLvl; }

  // Lichess opening book. For maia3/stockfish the engine mode already encodes
  // it (lcmaia / lcsf); a blend has no such mode, so the flag is what tells the
  // hybrid branch to look.
  botEngineBook = !!cfg.openingBook ||
                  cfg.engine === 'lcsf' || cfg.engine === 'lcmaia';

  // SF Variety: store slider percentages directly so sfPickLevel uses them
  botSfVar1 = cfg.sfvar1 || 0;
  botSfVar2 = cfg.sfvar2 || 0;

  // Maia3 ELO and temperature (temp derived from style gauge in new panel)
  maia3SetRating(cfg.elo || 1500);
  var m3TempEl = document.getElementById('maia3Temp');
  if (m3TempEl) { m3TempEl.value = cfg.maia3Temp || 1.0; document.getElementById('maia3TempVal').textContent = (cfg.maia3Temp || 1.0).toFixed(1); }

  // LC mode ratings (snap continuous ELO to nearest Lichess rating band)
  if (cfg.engine === 'lcsf')   { lcsfSetRating(_snapToLcBand(cfg.lcsfElo || 2000)); }
  if (cfg.engine === 'lcmaia') { lcSetRating(_snapToLcBand(cfg.lcMaiaLcElo || 2000)); maia3SetRating(cfg.lcMaiaMaiaElo || 1500); }
  // A blend's book asks the explorer at the same global LC+Maia uses, and
  // nothing set it for a blend — so the Lichess ELO beside the book switch did
  // nothing on Hybrid, and the book played at whatever band was left over
  // (1200 on a fresh page).
  if (cfg.engine === 'hybrid' && cfg.openingBook) lcSetRating(_snapToLcBand(cfg.lcMaiaLcElo || cfg.elo || 1500));

  // Temperature — store raw float; also update legacy maiaTemp DOM element for fallback reads
  if (cfg.tempValue != null) {
    botMaiaTempValue = Math.max(0.1, Math.min(4.0, parseFloat(cfg.tempValue) || 1.0));
    var _mTempEl = document.getElementById('maiaTemp');
    if (_mTempEl) _mTempEl.value = Math.min(3.0, Math.max(0.3, botMaiaTempValue));
  }
  // Temperature preset → sfPickLevel tier (deterministic=0 focused=1 neutral=2 varied=3 wild=4)
  var tempTierMap = { deterministic: 0, low: 1, neutral: 2, high: 3, wild: 4 };
  botSfTempLevel = tempTierMap.hasOwnProperty(cfg.tempPresetId) ? tempTierMap[cfg.tempPresetId] : 2;

  // Timing behavior — 'complexity' is now a live mode
  var timingMap = { complexity: 'complexity', instant: 'instant', fixed: 'fixed', mirror: 'mirror' };
  botSetTimeBehavior(timingMap[cfg.timingMode] || 'pace');
  botFixedDelayMs    = cfg.fixedDelayMs    || 5000;
  botMirrorOffsetPct = cfg.mirrorOffsetPct || 0;
  botCplxBase = cfg.cplxBase || 3;
  // Entropy scaled's Slower–Faster slider (−1 … +1, 0 = a typical person). A
  // config from before it existed has none: typical. Its old cplxMin / cplxMax
  // multipliers are no longer read — the fitted entropy curve replaced them.
  botThinkPace = Math.max(-1, Math.min(1, +cfg.thinkPace || 0));
  // Where Entropy-scaled timing gets its average: the clock ('clock', the
  // builder's default — time left ÷ moves left in a 40- or 60-move game, by
  // the time control), or the Base time slider ('fixed'). A config from before
  // the choice existed used the slider, so that is what an absent field means.
  // A saved cplxMovesPerGame (60 or 40) dates from when the builder chose it;
  // the time control decides now (botPlanGameMoves), and it is not read.
  botCplxBaseMode     = (cfg.cplxBaseMode === 'clock') ? 'clock' : 'fixed';

  // Human behaviour modifiers
  botBehavReconsider  = cfg.behavReconsider  !== false;
  botBehavBlink       = cfg.behavBlink       !== false;
  botBehavClockMirror = cfg.behavClockMirror !== false;
  botCanFlag          = cfg.canFlag          !== false;
  // Time-pressure feel. Both default to the tuned values rather than 0 so a
  // config saved before these existed still gets the graduated behaviour —
  // 0 would silently restore the old "ignore my own clock" model.
  botPressureDepth    = (cfg.pressureDepth  != null) ? Math.max(0, Math.min(1, +cfg.pressureDepth))  : 0.85;
  botDeficitWeight    = (cfg.deficitWeight  != null) ? Math.max(0, Math.min(1, +cfg.deficitWeight))  : 0.5;

  // Premove — the bot commits a reply before seeing the human's move, so the
  // human can practice baiting a premove and punishing it.
  botPremoveEnabled      = !!cfg.premoveEnabled;
  botPremoveRatePct      = (cfg.premoveRatePct   != null) ? +cfg.premoveRatePct   : 80;
  botPremoveMinPct       = (cfg.premoveMinPct    != null) ? +cfg.premoveMinPct    : 95;
  botPremoveOnlyLowClock = !!cfg.premoveOnlyLowClock;
  botPremoveOppClockSecs = (cfg.premoveOppClockSecs != null) ? +cfg.premoveOppClockSecs : 30;
  botPremoveClockSecs    = (cfg.premoveClockSecs != null) ? +cfg.premoveClockSecs : 30;
  botPremoveBustDelayMs  = (cfg.premoveBustDelayMs != null) ? +cfg.premoveBustDelayMs : 2000;

  // Time pressure max drop → drives sfEffectiveLevel floor
  botTimePressureMaxDrop = (cfg.timePressureMaxDrop != null) ? cfg.timePressureMaxDrop : null;

  // Candidate filter (absolute popularity floor; legacy cfg.blunderLimitCp is
  // ignored — the CP budget is now engine-verified per pick instead)
  botMinProbPct     = (cfg.minProbPct     != null) ? cfg.minProbPct     : 5;
  botBadDayMode     = !!cfg.badDayMode;

  // Conviction: the share of moves that play the top of the shaped
  // distribution outright. A config from before it was a control ran a fixed
  // 30%, so that is what an absent field means; the builder loads it the same
  // way. (A saved noUpgradeGuard is ignored — that check now belongs to Bad Day
  // and time pressure; see applyDegradationEvalGuard.)
  botConvictionPct  = (cfg.convictionPct != null)
    ? Math.max(0, Math.min(100, +cfg.convictionPct || 0)) : 30;
  // Optimize: Stockfish's choice among Maia's likely moves. Absent means off.
  botOptimizePct = botOptimizeFrom(cfg.optimizePct);
  // Blind Conviction: the personality alone picks the move (blindConvictionPick).
  botBlindConviction = !!cfg.blindConviction;
  // Its Choice mix; a bot saved before the mix plays its favourite every move.
  botBlindChoicePcts = blindChoicePctsFrom(cfg.blindChoicePcts);
  // A Temp is an opponent's, asked for in a Lichess game's chat, never part of
  // a bot: a bot newly applied picks as it was built until the bridge sets one.
  // So is a Maia temperature asked for there.
  botBlendTemp = null;
  botChatMaiaTemp = null;
  botChatBook = null;

  // Draw behaviour + stalemate seeking (desperation)
  // Draws: accept unless more than 200 cp ahead, by default. A config from
  // before that default (no drawDefaults marker) that still carries the OLD
  // untouched default — off, at 50 cp — is read as the default it was, and
  // gets the new one; anything else in an old config was chosen, and stands.
  // The builder does the same mapping when it loads one, so its toggle shows
  // what will run.
  {
    const oldDefault = !(cfg.drawDefaults >= 2) && !cfg.acceptDraws &&
                       (cfg.drawAcceptMarginCp == null || +cfg.drawAcceptMarginCp === 50);
    botAcceptDraws      = oldDefault ? true : (cfg.acceptDraws !== undefined ? !!cfg.acceptDraws : true);
    botDrawAcceptMargin = oldDefault ? DRAW_ACCEPT_DEFAULT_CP
                        : (cfg.drawAcceptMarginCp != null ? +cfg.drawAcceptMarginCp : DRAW_ACCEPT_DEFAULT_CP);
  }
  // Takebacks per game: -1 every one, 0 never, N the first N. A config from
  // before the setting takes every one back, like a quick-start bot.
  botTakebackLimit = (cfg.takebackLimit != null && isFinite(+cfg.takebackLimit))
    ? Math.max(-1, Math.trunc(+cfg.takebackLimit)) : -1;
  // A bot built in the panel judges draws at its own strength unless it says
  // otherwise, so loading one clears the quick-start override.
  botDrawUseObjectiveEval = !!cfg.drawUseObjectiveEval;
  botOfferDraws       = !!cfg.offerDraws;
  botOfferDrawThresh  = (cfg.offerDrawThreshCp  != null) ? +cfg.offerDrawThreshCp  : 50;
  botOfferDrawMove    = (cfg.offerDrawFromMove  != null) ? +cfg.offerDrawFromMove  : 20;
  botStaleSeek        = !!cfg.staleSeek;
  botStaleSeekMove    = (cfg.staleSeekFromMove  != null) ? +cfg.staleSeekFromMove  : 30;
  botStaleSeekCp      = (cfg.staleSeekCp        != null) ? +cfg.staleSeekCp        : 500;

  // Time pressure curves (cvA = ELO degradation, cvB = temperature ramp — it
  // flattens the move distribution rather than cutting it off; see
  // timePressureTempByThink).
  // Each mechanism has its own off flag (pressureOffA / pressureOffB); older
  // configs only carry the master pressureOff flag, which disables both.
  var _tpOffA = (cfg.pressureOffA != null) ? !!cfg.pressureOffA : !!cfg.pressureOff;
  var _tpOffB = (cfg.pressureOffB != null) ? !!cfg.pressureOffB : !!cfg.pressureOff;
  botPressureCurveA = (!_tpOffA && cfg.ctrlA && cfg.ctrlA.length >= 2) ? cfg.ctrlA : null;
  // ctrlB's y-axis changed from a 0-100 distribution % to a sampling
  // temperature (user-adjustable ceiling, panel slider caps at 15). A save
  // from before that change carries percentage-scale points (routinely >15)
  // that would misread as an absurd temperature and wreck move sampling —
  // discard and let the panel reseed a fresh curve from the current base
  // Temperature instead.
  var _ctrlBLooksLegacy = cfg.ctrlB && cfg.ctrlB.some(function(p){ return +p.y > 15; });
  botPressureCurveB = (!_tpOffB && cfg.ctrlB && cfg.ctrlB.length >= 2 && !_ctrlBLooksLegacy) ? cfg.ctrlB : null;

  // Weaponizer
  botWeaponizerEnabled = !!cfg.weaponizerEnabled;
  // Trigger is the opponent's remaining clock, not the bot's lead over it — a
  // 5-minute lead means nothing in a 90-minute game, but 15 s left is always
  // flaggable. Bots saved before this change carry weaponizerLeadSec instead;
  // that value was a lead, not a threshold, so it is ignored in favour of the
  // 15 s default rather than silently reinterpreted.
  botWeaponizerTriggerMs = (cfg.weaponizerTriggerSec != null)
    ? Math.max(1, Math.min(120, +cfg.weaponizerTriggerSec)) * 1000
    : 15000;
  botWeaponizerMinMs   = Math.max(0, Math.min(5, +cfg.weaponizerMinSec || 0)) * 1000;

  // Calm ↔ Panicky (-5..+5) → how far curve B's temperature escalation goes:
  // fully Calm leaves temperature untouched by time pressure, 0 runs the curve
  // as drawn, fully Panicky 2.5× (tempPressureMult, continuous).
  //
  // A config saved before that scale (no tempPressureScale) keeps exactly the
  // behaviour it was saved with — below +1 nothing, +1/+2 the curve, +3 and up
  // 2.5× — because its curve was drawn for that scale, up to T 8 by default,
  // and reading it on the new one would make every neutral old bot wild. The
  // panel does the same remap when it loads one, so the slider shows it.
  var cp = +cfg.calmPanickyValue || 0;
  botTempPressureMult = (cfg.tempPressureScale >= 2)
    ? tempPressureMult(cp)
    : (cp >= 3 ? 2.5 : cp >= 1 ? 1 : 0);
  botTimePressure = botTempPressureMult < 0.5 ? 'steady'
                  : botTempPressureMult < 1.75 ? 'normal' : 'panicky';

  // Opening — per-colour stages (As White / As Black): Repertoire, then Main
  // Line, each on or off. The bot only plays one colour per game, so the stages
  // that run are resolved from its colour at game start (botStart).
  // Back-compat: configs saved before the stages were separate carry one mode
  // per colour (openingModeWhite/Black), and older ones a single openingMode.
  var _stagesFor = function(C) {
    if (cfg['openingRep' + C] !== undefined || cfg['openingMainLine' + C] !== undefined) {
      return { rep: !!cfg['openingRep' + C], mainLine: !!cfg['openingMainLine' + C] };
    }
    var m = cfg['openingMode' + C];
    if (cfg.openingModeWhite === undefined && cfg.openingModeBlack === undefined) m = cfg.openingMode;
    return botOpeningStagesFromMode(m || 'off');
  };
  var _stW = _stagesFor('White'), _stB = _stagesFor('Black');
  // A builder slot is one opening name with the lines ticked under it
  // (`lines`: [{code, name, moves}]) and the splits at the bot's own branch
  // points (`fork`: {path: {san: pct}}); repDecide plays exactly those. A slot
  // saved before ticking existed has only a code and a name, and repDecide
  // reads that as the one table entry it names (repSlotLines). `weight`,
  // `exactEco` and `familyPrefix` are still filled for the legacy slide-in
  // panel, which draws from them.
  var mapSlot = function(s) {
    var out = { eco: s.code, exactEco: s.code, familyPrefix: (s.code || '').slice(0,2),
                name: s.name, pct: s.pct, weight: +s.pct || 0 };
    if (s.fam) out.fam = s.fam;
    if (Array.isArray(s.lines) && s.lines.length) {
      out.lines = s.lines.map(function(L) { return { code: L.code || '', name: L.name || '', moves: String(L.moves || '') }; });
      out.fork = JSON.parse(JSON.stringify(s.fork || {}));
    }
    if (s.depth && typeof s.depth === 'object') out.depth = JSON.parse(JSON.stringify(s.depth));
    return out;
  };
  // "No opening sequence" is a slot in the builder's list, with a percentage
  // like any opening, but no line to steer into: it leaves the matcher's slots
  // and becomes the share of games the whole sequence sits out (botStart).
  var _repList = function(C) { return (cfg.repSlots && cfg.repSlots[C]) || []; };
  botOpeningConfig.white        = _repList('white').filter(function(s) { return !(s && s.none); }).map(mapSlot);
  botOpeningConfig.black        = _repList('black').filter(function(s) { return !(s && s.none); }).map(mapSlot);
  botOpeningConfig.noneWhite    = botOpeningNoneShare(_repList('white'));
  botOpeningConfig.noneBlack    = botOpeningNoneShare(_repList('black'));
  // 'masters' | 'lichess' (at the engine's rating) | 'band' (Lichess, custom band).
  botOpeningConfig.source       = (cfg.openingSource === 'lichess' || cfg.openingSource === 'band') ? cfg.openingSource : 'masters';
  botOpeningConfig.maxBookDepth = cfg.openingDepth  || 20;
  botOpeningConfig.minGames     = cfg.openingMinGames || 4;
  // Chess960 opening: a bot saved before the setting plays 960 from move 1, as it did.
  botOpeningConfig.book960      = (cfg.opening960 === 'top' || cfg.opening960 === 'sample') ? cfg.opening960 : 'off';
  // The custom band's ends (read only under source 'band'). Bots saved on dev
  // for a few hours on Nov 26 kept them as the Chess960 row's own.
  const _band = v => (v != null && v !== '' && LC_RATING_BUCKETS.includes(+v)) ? +v : null;
  botOpeningConfig.ratingFrom   = _band(cfg.openingRatingFrom !== undefined ? cfg.openingRatingFrom : cfg.opening960RatingFrom);
  botOpeningConfig.ratingTo     = _band(cfg.openingRatingTo !== undefined ? cfg.openingRatingTo : cfg.opening960RatingTo);
  // The Chess960 book's own band; both null keeps it on the Database's.
  botOpeningConfig.ratingFrom960 = _band(cfg.opening960From);
  botOpeningConfig.ratingTo960   = _band(cfg.opening960To);
  botOpeningConfig.strictness   = 0.8;
  if (cfg.modernOnly) botOpeningConfig.since = '2020-01'; else delete botOpeningConfig.since;
  botOpeningConfig.repWhite      = _stW.rep;
  botOpeningConfig.repBlack      = _stB.rep;
  botOpeningConfig.mainLineWhite = _stW.mainLine;
  botOpeningConfig.mainLineBlack = _stB.mainLine;
  delete botOpeningConfig.modeWhite;
  delete botOpeningConfig.modeBlack;
  // Provisional summary for the legacy inline opening UI; the per-colour stages
  // decide at game start.
  var _provSt = (_stW.rep || _stW.mainLine) ? _stW : _stB;
  botSetOpeningMode(_provSt.rep ? 'preferred' : _provSt.mainLine ? 'mainline' : 'none');

  // Hybrid slots: panel sends type 'sf' (level 1–10 in s.level); the legacy
  // panel sent 'stockfish' (s.sfLevel). Accept both — checking only
  // 'stockfish' silently turned every SF slot into a Maia slot.
  if (cfg.engine === 'hybrid' && cfg.hybridSlots && cfg.hybridSlots.length) {
    botHybridSlots = cfg.hybridSlots.map(function(s) {
      var isSf = (s.type === 'stockfish' || s.type === 'sf');
      return {
        type:   isSf ? 'sf' : 'maia',
        // Both slot types now carry a real ELO: a Flounder slot is a rating,
        // exactly like a Maia slot, rather than a skill level pretending to be
        // one. `level` stays for the plain-search fallback path only.
        // Clamped to the range each engine is set over (the panel's slot boxes
        // enforce the same), so a config saved before they did — a "20" typed
        // into a Maia slot — cannot reach the engine as a rating.
        elo:    isSf ? (s.flounderElo != null
                        ? Math.max(FLOUNDER_ELO_MIN, Math.min(FLOUNDER_ELO_MAX, Math.round(s.flounderElo)))
                        : flounderEloFromLegacyLevel(Math.min(20, Math.max(1, (s.sfLevel || s.level || 5) * 2))))
                     : Math.max(600, Math.min(2600, s.elo || 1500)),
        level:  isSf ? Math.min(20, Math.max(1, (s.sfLevel || s.level || 5) * 2))
                     : Math.round((s.elo || 1500) / 200),
        weight: s.pct || 0
      };
    });
    botRenderHybridSlots();
  }

  // Move quality range (dual slider)
  botDayLower = (cfg.dayLower != null) ? cfg.dayLower : 0;
  botDayUpper = (cfg.dayUpper != null) ? cfg.dayUpper : 100;

  // Attractor + piece values — used live by applyMoveAttractors()
  window._bcpAttractorValues  = cfg.attractorValues || {};
  window._bcpPieceValues      = cfg.pieceValues     || {};
  // Confounder and Sharp read Maia whatever the engine (botMaiaChildProbe):
  // start its worker, which loads the model if this browser has it.
  if (typeof botUsesMaiaChild === 'function' && botUsesMaiaChild() &&
      typeof _maiaWorker !== 'undefined' && !_maiaWorker && typeof maiaInit === 'function') {
    try { maiaInit(); if (typeof _maiaLoadMappings === 'function') _maiaLoadMappings(); } catch (e) {}
  }
  window._bcpCpBudget         = cfg.cpBudget;
  // Hard Floor: the absolute backstop on picks from ANY mechanism
  // (applyHardFloorBackstop). Budget remains the personality's own ceiling,
  // enforced in applyCpBudgetAcceptance, and also scales attractor push.
  // Defaults to Budget for configs saved before Hard Floor existed.
  window._bcpCpHardFloor      = (cfg.hardFloorCp != null) ? cfg.hardFloorCp : cfg.cpBudget;
  // User-defined custom controls: [{ id, name, metric, phase, value }]
  window._bcpCustomControls   = Array.isArray(cfg.customControls) ? cfg.customControls : [];
  window._bcpHustlerTempMode  = (cfg.personalityId === 'hustler');
  window._bcpPresetName       = cfg.personalityName || '';

  if (!(opts && opts.keepModal)) closeBotModal();
  // The panel's START button means "apply AND play", which is why this has
  // always ended by starting a game. A shared link only means "apply": the
  // visitor has not asked to play yet, and on a first visit this was starting a
  // game silently behind the welcome panel. The flag is set on the synthetic
  // message botCheckShareUrl posts, never on a config that gets saved.
  if (!applyOnly) botStart();
}


// ═══════════════════════════════════════════════════════════════════════════
// THE LAST BOT PLAYED
// ═══════════════════════════════════════════════════════════════════════════
// Every visit used to open against Flounder 600, whoever you had been playing:
// the start-up block applies that quick pick unconditionally, and nothing else
// was remembered. Now the opponent of the last game started in this browser
// comes back — the builder's whole config if one was applied (personality,
// book, timing: everything the builder sent), then any quick-block pick made
// on top of it, then the colour and the clock that game used.
//
// Saved when a game STARTS, not when it ends: a resigned or abandoned game
// still played that bot. A live game interrupted by a reload is a different
// thing and has its own snapshot (bm_liveGame), restored after this.
const BM_LASTBOT_KEY = 'bm_lastBot';

// cfgOverride: a builder config to remember instead of the applied one (a
// Lichess host's update, waiting for its next game).
function bmLastBotSave(cfgOverride) {
  // A Lichess game borrows the colour and clock; the user's last bot stands.
  if (typeof lichessStartingGame === 'function' && lichessStartingGame()) return;
  try {
    let cfg = cfgOverride || window._lastAppliedBotConfig || null;
    if (cfg) { cfg = Object.assign({}, cfg); delete cfg._applyOnly; }
    const tc = TIME_CONTROLS[botSelectedTC];
    const clock = (botSelectedTC !== 'untimed' && tc && tc.time > 0) ? Object.assign({}, tc) : null;
    localStorage.setItem(BM_LASTBOT_KEY, JSON.stringify({
      v: 1,
      ts: Date.now(),
      cfg: cfg,
      pick: window._quickBotLastPick || null,
      net: typeof botMaiaNet !== 'undefined' ? botMaiaNet : 'maia3',
      color: botColorPref,
      variant: botVariantPref,
      clock: clock
    }));
  } catch (e) {
    console.warn('bmLastBotSave failed — next visit will not remember this bot:', e);
  }
}

function bmLastBotRestore() {
  let rec = null;
  try { rec = JSON.parse(localStorage.getItem(BM_LASTBOT_KEY) || 'null'); } catch (e) { rec = null; }
  if (!rec || rec.v !== 1) return false;
  try {
    if (rec.cfg && rec.cfg.type === 'botConfig') {
      botApplyPanelConfig(Object.assign({}, rec.cfg), true);
      _panelPushConfig(rec.cfg);
      // The start-up pick queued "Flounder 600" for the builder's first
      // opening; it would overwrite the bot just restored there.
      window._quickBotPanelPick = null;
    }
    if (rec.net === 'stoat') {
      botMaiaNet = 'stoat';
      window._botNetChosen = true;
      stoatInit();
    }
    if (rec.pick && typeof quickBotPick === 'function') quickBotPick(String(rec.pick), true);
    if (rec.color) botSetPlayerColor(rec.color);
    if (rec.variant) botSetVariant(rec.variant);
    if (rec.clock && rec.clock.time > 0) {
      botSetBaseMin(Math.round(rec.clock.time / 60));
      botSetIncSec(rec.clock.inc || 0);
      // After the two setters, which rebuild the entry without the builder's
      // bonus-time fields.
      TIME_CONTROLS.custom = Object.assign({}, rec.clock);
      botSelectedTC = 'custom';
    } else {
      botSetBaseMin(0);
      botSetIncSec(0);
    }
    if (typeof quickBotSync === 'function') quickBotSync();
    return true;
  } catch (e) {
    console.warn('bmLastBotRestore failed:', e);
    return false;
  }
}
document.addEventListener('DOMContentLoaded', bmLastBotRestore);

// Show the builder the same bot, so opening it never names a different
// opponent from the one Start is about to play. Its iframe loads alongside the
// page and may not be listening yet: the push waits for its load if need be,
// and openBotModal repeats it once on the first opening.
function _panelPushConfig(cfg) {
  window._panelPendingConfig = cfg;
  const f = document.getElementById('botModalFrame');
  if (!f) return;
  const send = function () {
    try { f.contentWindow.postMessage({ type: 'loadConfig', config: cfg }, location.origin); } catch (e) {}
  };
  // readyState alone is not enough: before the real document arrives the
  // frame holds an about:blank that is already "complete".
  let ready = false;
  try {
    ready = f.contentDocument.readyState === 'complete' &&
            typeof f.contentWindow.applyBotConfig === 'function';
  } catch (e) {}
  if (ready) send(); else f.addEventListener('load', send, { once: true });
}

// ═══════════════════════════════════════════════════════════════════════════
// SESSION PERSISTENCE — surviving a backgrounded phone
// ═══════════════════════════════════════════════════════════════════════════
// Android discards a backgrounded WebView under memory pressure, and this app
// is an unusually fat target: a 23MB Maia net plus Stockfish WASM resident.
// When it comes back the page has RELOADED, and because nothing about a live
// game was ever persisted the user landed on the home screen with the game
// gone. beforeunload does not fire on an OS kill, so the snapshot is written
// eagerly — after every move and on visibilitychange — rather than on exit.
//
// Multiplayer is deliberately excluded: the room lives on the server, and a
// restored client would be reasoning about a position the server disagrees
// with. Those reconnect through the multiplayer path or not at all.
const BM_SESSION_KEY = 'bm_liveGame';
const BM_SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function bmSessionEligible() {
  if (typeof mpRoomId !== 'undefined' && mpRoomId) return false;   // multiplayer
  if (typeof replayActive !== 'undefined' && replayActive) return false;
  // A premove puzzle is played on a borrowed bot and restarts in one tap.
  if (typeof pzGameOnBoard === 'function' && pzGameOnBoard()) return false;
  if (typeof gameOver === 'undefined' || gameOver) return false;
  if (typeof gameMovesAlgebraic === 'undefined' || !gameMovesAlgebraic.length) return false;
  // Lichess holds this game. Asked last: start-up (loadPos → updatePlayerBoxes)
  // gets here before the bridge's state further down the page exists, and
  // touching it then throws — but with no moves played, the line above has
  // already returned.
  if (typeof lichessHostTab === 'function' && lichessHostTab()) return false;
  return true;
}

function bmSessionSave() {
  if (!bmSessionEligible()) return;
  try {
    const fullmove = Math.floor(gameMovesAlgebraic.length / 2) + 1;
    const snap = {
      v: 1,
      ts: Date.now(),
      fen: boardToFen(board, turn, castling, epSq, halfmoveClock, fullmove),
      moves: gameMovesAlgebraic.slice(),
      lastMoveFrom: lastMoveFrom,
      lastMoveTo: lastMoveTo,
      startFen: (typeof _gameStartFen !== 'undefined') ? _gameStartFen : null,
      chess960: !!chess960,
      startSans: (typeof _gameStartSans !== 'undefined' && _gameStartSans) ? _gameStartSans.slice() : [],
      startBase: (typeof _gameStartBase !== 'undefined') ? _gameStartBase : null,
      halfmoveClock: halfmoveClock,
      positionCounts: Object.assign({}, positionCounts),
      flipped: !!boardFlipped,
      sameScreen: sameScreenGame,
      clock: {
        control: clockControl,
        inc: clockInc,
        w: clockTimeW,
        b: clockTimeB
      },
      bot: botActive ? {
        active: true,
        playerColor: botPlayerColor,
        startClockMs: botStartClockMs,
        moveHistory: botMoveHistory.slice(),
        sanHistory: botSanHistory.slice(),
        takebacksUsed: botTakebacksUsed,
        config: botCollectConfig('session', (document.getElementById('botNameInput') || {}).value || '')
      } : { active: false }
    };
    localStorage.setItem(BM_SESSION_KEY, JSON.stringify(snap));
  } catch (e) {
    // Never break the game over a failed snapshot — but never fail silently
    // either. A swallowed throw here is exactly how a stale element id went
    // unnoticed: the game looked fine and simply stopped being resumable.
    console.warn('bmSessionSave failed — game will not be resumable:', e);
  }
}

function bmSessionClear() {
  try { localStorage.removeItem(BM_SESSION_KEY); } catch (e) {}
}

// Called from updatePlayerBoxes(), alongside maybeAutoSaveGame — the one place
// that already runs after every move and every turn change.
function maybeSessionSave() {
  if (typeof gameOver !== 'undefined' && gameOver) { bmSessionClear(); return; }
  bmSessionSave();
}

function bmSessionRead() {
  try {
    const raw = localStorage.getItem(BM_SESSION_KEY);
    if (!raw) return null;
    const snap = JSON.parse(raw);
    if (!snap || snap.v !== 1 || !snap.fen) return null;
    if (!snap.moves || !snap.moves.length) return null;
    if (Date.now() - (snap.ts || 0) > BM_SESSION_MAX_AGE_MS) { bmSessionClear(); return null; }
    return snap;
  } catch (e) { return null; }
}

function bmSessionRestore() {
  // A snapshot written before host tabs stopped writing one.
  if (typeof lichessHostTab === 'function' && lichessHostTab()) { bmSessionClear(); return false; }
  const snap = bmSessionRead();
  if (!snap) return false;
  try {
    // Bot identity first: botApplyConfig touches sliders and the colour
    // buttons, and botSetPlayerColor flips the board. Doing it before the
    // position means nothing it changes can clobber the restored board.
    if (snap.bot && snap.bot.active && snap.bot.config) {
      botApplyConfig(snap.bot.config);
      botPlayerColor  = snap.bot.playerColor || botPlayerColor;
      botStartClockMs = (snap.bot.startClockMs != null) ? snap.bot.startClockMs : null;
      botMoveHistory  = Array.isArray(snap.bot.moveHistory) ? snap.bot.moveHistory.slice() : [];
      botSanHistory   = Array.isArray(snap.bot.sanHistory)  ? snap.bot.sanHistory.slice()  : [];
      botTakebacksUsed = +snap.bot.takebacksUsed || 0;
    }

    // Clocks: clockInit resets the times to the control defaults, so it has to
    // run first and the saved times go on top of it.
    clockStop();
    if (snap.sameScreen) _sameScreenClock(snap.sameScreen.tc);
    sameScreenGame = snap.sameScreen || null;
    clockInit(snap.clock ? snap.clock.control : 'untimed');
    if (snap.clock) {
      if (typeof snap.clock.inc === 'number') clockInc = snap.clock.inc;
      clockTimeW = snap.clock.w;
      clockTimeB = snap.clock.b;
    }

    // Position. parseFen sets turn/castling/epSq as a side effect. A Chess960
    // game reads its start first: that position says which rooks castle.
    setChess960(!!snap.chess960);
    if (snap.chess960 && snap.startFen) parseFen(snap.startFen);
    board = parseFen(snap.fen);
    // Charge the player who was on move for the time the app was gone. The
    // snapshot records when it was written, so this is real elapsed time, not
    // a guess — without it, closing the tab was a free pause, which is exactly
    // what a clock is supposed to prevent. Applied AFTER parseFen because that
    // is what sets `turn`.
    if (snap.clock && snap.clock.control !== 'untimed' && typeof snap.ts === 'number') {
      const awaySec = Math.max(0, Math.floor((Date.now() - snap.ts) / 1000));
      if (awaySec > 0) {
        if (turn === 'w') clockTimeW = Math.max(0, clockTimeW - awaySec);
        else              clockTimeB = Math.max(0, clockTimeB - awaySec);
      }
    }
    halfmoveClock      = snap.halfmoveClock || 0;
    positionCounts     = snap.positionCounts || {};
    gameMovesAlgebraic = Array.isArray(snap.moves) ? snap.moves.slice() : [];
    lastMoveFrom       = (snap.lastMoveFrom != null) ? snap.lastMoveFrom : -1;
    lastMoveTo         = (snap.lastMoveTo   != null) ? snap.lastMoveTo   : -1;
    _gameStartFen      = snap.startFen  || null;
    _gameStartSans     = Array.isArray(snap.startSans) ? snap.startSans.slice() : [];
    _gameStartBase     = (_gameStartSans.length && snap.startBase) || null;
    gameOver = false; gameOverMsg = '';
    promotionPending = null; premoveQueue = [];
    selSq = -1; legalMoves = []; dragFrom = -1; dragMoved = false; hoverSq = -1;
    clearPreview();
    setAwaitingConfirm(false);

    boardFlipped = !!snap.flipped;
    viewFlip = false;   // restoring a seat, not a view
    const bcol = document.getElementById('board-col');
    if (bcol) bcol.classList.toggle('board-flipped', boardFlipped);

    atkMap = buildAtk(board);
    const _rp = computePins(board);
    pinnedWSquares = _rp.w; pinnedBSquares = _rp.b;
    if (typeof indInitAll === 'function') { indInitAll(); indApply(); }

    // Bot game UI: mirror what botStart() puts on screen.
    if (snap.bot && snap.bot.active) {
      botActive = true;
      botThinking = false;
      const _ga = document.getElementById('gameActions');
      if (_ga) _ga.style.display = 'flex';
      if (typeof botUpdatePlayerNames === 'function') botUpdatePlayerNames(botPlayerColor);
      const startBtn = document.getElementById('botStartBtn');
      const stopBtn  = document.getElementById('botStopBtn');
      const sideBtn  = document.getElementById('botSidebarBtn');
      if (startBtn) startBtn.textContent = '↺ Restart Bot Game';
      if (stopBtn)  stopBtn.style.display = '';
      if (sideBtn)  { sideBtn.style.borderColor = '#22a85a'; }
    }

    updatePlayerBoxes();
    render();
    if (typeof landingDismiss === 'function') landingDismiss();

    // Resume the clock only for a timed game that still has time on both sides.
    // Time spent away IS charged (see the deduction above), so a game left long
    // enough comes back already lost on time rather than silently paused —
    // which is what a clock means. Declare that here rather than leaving a
    // playable board sitting at 0:00.
    if (clockControl !== 'untimed') {
      if (clockTimeW <= 0)      clockTimeout('w');
      else if (clockTimeB <= 0) clockTimeout('b');
      else                      clockStart();
    }

    // If it is the bot's move, let it play. The delay matches botStart's, and
    // gives the engines a moment to come back up after the reload.
    if (botActive) {
      const botColor = (botPlayerColor === 'white') ? 'b' : 'w';
      if (turn === botColor) setTimeout(botMakeMove, 1200);
      else if (typeof botUserTurnStartMs !== 'undefined') botUserTurnStartMs = Date.now();
    }

    bmSessionToast();
    return true;
  } catch (e) {
    console.warn('session restore failed', e);
    bmSessionClear();
    return false;
  }
}

// Says what happened and offers the way out, because silently dropping someone
// into a half-played game is its own kind of confusing.
function bmSessionToast() {
  const old = document.getElementById('bm-session-toast'); if (old) old.remove();
  const d = document.createElement('div');
  d.id = 'bm-session-toast';
  d.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);' +
    'background:#14161a;border:0.5px solid rgba(74,200,120,0.5);border-radius:6px;' +
    'color:#e8e6e0;font-family:system-ui,sans-serif;font-size:12px;padding:10px 14px;' +
    'display:flex;align-items:center;gap:12px;z-index:9999;box-shadow:0 4px 18px rgba(0,0,0,0.4);';
  const span = document.createElement('span');
  span.textContent = '♟ Game resumed';
  const btn = document.createElement('button');
  btn.textContent = 'Start fresh';
  btn.style.cssText = 'background:none;border:0.5px solid rgba(232,230,224,0.35);' +
    'border-radius:4px;color:#e8e6e0;font-size:11px;padding:3px 9px;cursor:pointer;font-family:inherit;';
  btn.onclick = function () {
    bmSessionClear();
    d.remove();
    if (typeof botStop === 'function' && botActive) botStop();
    if (typeof resetGame === 'function') resetGame();
    if (typeof landingShow === 'function') landingShow();
  };
  d.appendChild(span); d.appendChild(btn);
  document.body.appendChild(d);
  setTimeout(function () { if (d.parentNode) d.remove(); }, 9000);
}

// Write on the way out as well as after each move: visibilitychange is the one
// signal Android reliably delivers before discarding the page.
document.addEventListener('visibilitychange', function () {
  if (document.hidden) bmSessionSave();
});
window.addEventListener('pagehide', bmSessionSave);

// Restore after the whole app has finished its own inline start-up, so nothing
// downstream re-initialises the board out from under the restored position.
window.addEventListener('load', function () {
  setTimeout(function () {
    // A multiplayer rejoin takes precedence: the server holds the real game,
    // and this local snapshot never covers multiplayer anyway.
    if (typeof _mpResumePending !== 'undefined' && _mpResumePending) return;
    if (typeof mpRoomId !== 'undefined' && mpRoomId) return;
    try { bmSessionRestore(); } catch (e) { console.warn('session restore', e); }
  }, 500);
});

// ── Shared bot links ─────────────────────────────────────────────────────────
// A bot used to be shareable only as a downloaded .json: build it, save the
// file, mail it, have the other person upload it. That ends every path where
// somebody posts a bot for other people to try, which is the one thing that
// makes a bot builder spread. A whole config is about a kilobyte, so it fits
// in a link.
//
// The payload rides in the HASH, never the query string. A fragment is not sent
// to the server, so a shared bot stays exactly as private as one kept on disk —
// the same promise the rest of the site makes — and it dodges every URL-length
// limit that lives in server headers.
function _botDecodeShare(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

function botCheckShareUrl() {
  const m = /[#&]bot=([A-Za-z0-9\-_]+)/.exec(location.hash || '');
  if (!m) return;
  let cfg = null;
  try { cfg = _botDecodeShare(m[1]); } catch (e) { cfg = null; }
  // A malformed or foreign payload is ignored rather than half-applied: the
  // type tag is what the message handler below keys on, so anything without it
  // would be dropped there anyway.
  if (!cfg || cfg.type !== 'botConfig') {
    console.warn('shared bot link could not be read');
    return;
  }
  // Straight down the panel's own path. postMessage to ourselves fires the
  // listener that already exists for the iframe, so a link and the builder
  // agree on what a config means by construction — there is no second
  // interpretation of the format to keep in step. _applyOnly stops it starting
  // a game the visitor has not asked for yet; the toast below offers that.
  try {
    window.postMessage(Object.assign({}, cfg, { _applyOnly: true }), location.origin);
  } catch (e) { return; }
  // Drop the payload from the address bar. Left in place it would re-apply on
  // every reload, quietly reverting any edit the visitor made to the bot they
  // were given. replaceState so there is no history entry to go back through.
  try {
    history.replaceState(null, '', location.pathname + location.search);
  } catch (e) {}
  setTimeout(function () { bmSharedBotToast(cfg); }, 400);
}

// Does this config need the Maia model? Same rule the panel uses in
// _maybePromptMaiaForConfig: the two Maia engines, or a hybrid carrying a Maia
// slot with real weight behind it.
function _botConfigNeedsMaia(cfg) {
  if (!cfg) return false;
  if (cfg.engine === 'maia3' || cfg.engine === 'lcmaia') return true;
  // Confounder and Sharp read Maia on any engine.
  const av = cfg.attractorValues || {};
  if (+av.entropy || +av.sharpness) return true;
  return cfg.engine === 'hybrid' && Array.isArray(cfg.hybridSlots) &&
         cfg.hybridSlots.some(function (s) { return s && s.type === 'maia' && (+s.pct || 0) > 0; });
}

// Says what arrived, and offers the one action that follows. Without it a
// shared bot loads invisibly: the board looks untouched, and the visitor has no
// reason to think pressing Start plays anything but the default opponent.
//
// A shared bot that needs Maia gets the download offered HERE rather than a
// note telling it to go find the bot panel. Most of what the builder can do
// only works on Maia, so bots worth sharing are usually Maia bots — sending a
// stranger off to hunt for a button is where that link would be abandoned.
function bmSharedBotToast(cfg) {
  const name = (cfg && (cfg.botName || cfg.name)) || '';
  const old = document.getElementById('bm-sharedbot-toast'); if (old) old.remove();
  const d = document.createElement('div');
  d.id = 'bm-sharedbot-toast';
  d.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);' +
    'max-width:min(92vw,420px);background:#14161a;border:0.5px solid rgba(74,159,212,0.55);' +
    'border-radius:6px;color:#e8e6e0;font-family:system-ui,sans-serif;font-size:12px;' +
    'padding:10px 14px;display:flex;align-items:center;gap:12px;z-index:9999;' +
    'box-shadow:0 4px 18px rgba(0,0,0,0.4);';
  const span = document.createElement('span');
  span.style.cssText = 'flex:1;min-width:0;line-height:1.45;';
  const btn = document.createElement('button');
  btn.style.cssText = 'flex-shrink:0;background:none;border:0.5px solid rgba(232,230,224,0.35);' +
    'border-radius:4px;color:#e8e6e0;font-size:11px;padding:4px 10px;cursor:pointer;' +
    'font-family:inherit;white-space:nowrap;';
  d.appendChild(span); d.appendChild(btn);
  document.body.appendChild(d);

  const label = name ? ('♟ Bot loaded: ' + name) : '♟ Shared bot loaded';
  const play = function () {
    d.remove();
    if (typeof bmWelcomeDismiss === 'function') bmWelcomeDismiss();
    setTimeout(function () { if (typeof botStart === 'function') botStart(); }, 300);
  };

  // A Stoat bot needs Stoat, a different download from Maia 3's.
  const beta = !!cfg && cfg.maiaNet === 'stoat' && (cfg.engine === 'maia3' || cfg.engine === 'lcmaia') &&
               typeof _stoat !== 'undefined';
  const maiaReady = beta ? _stoat.ready : ((typeof _maiaReady !== 'undefined') && _maiaReady);
  const netStatus = function () { return beta ? _stoat.status : ((typeof _maiaStatus !== 'undefined') ? _maiaStatus : ''); };
  const netProgress = function () { return beta ? _stoat.progress : ((typeof _maiaProgress !== 'undefined') ? _maiaProgress : 0); };
  if (!_botConfigNeedsMaia(cfg) || maiaReady) {
    span.textContent = label;
    btn.textContent = 'Play it';
    btn.onclick = play;
    // Nothing is pending, so it can time out like any other notice.
    setTimeout(function () { if (d.parentNode) d.remove(); }, 12000);
    return;
  }

  // Needs Maia, and it is not here yet. No auto-dismiss: this one is waiting on
  // an answer, and a notice that vanishes mid-download is worse than none.
  // The beta is already loading by itself (applying the link's config started
  // it); its button only waits for it. Maia 3 stays a 44 MB download to agree to.
  span.innerHTML = label + '<br><span style="opacity:0.75;font-size:11px;">' +
    (beta ? 'Uses the Stoat model — loading it now (11&nbsp;MB, one time).'
          : 'Uses the Maia 3 model — a one-time 44&nbsp;MB download to this browser.') + '</span>';
  btn.textContent = beta ? '▶ Play' : '↓ Download & play';
  if (beta && typeof stoatDownloadModel === 'function') { try { stoatDownloadModel(); } catch (e) {} }
  const download = beta ? (typeof stoatDownloadModel === 'function' ? stoatDownloadModel : null)
                        : (typeof maiaDownloadModel === 'function' ? maiaDownloadModel : null);
  btn.onclick = function () {
    if (!download) { play(); return; }
    btn.disabled = true;
    btn.style.opacity = '0.6';
    btn.style.cursor = 'default';
    btn.textContent = 'Starting…';
    try { download(); } catch (e) {}
    // Poll rather than reach into the engine's status plumbing: this notice is
    // short-lived, and _maiaStatus/_maiaProgress are exactly what the panel's
    // own readouts are painted from.
    const tick = setInterval(function () {
      if (!d.parentNode) { clearInterval(tick); return; }
      const st = netStatus();
      if (st === 'downloading') {
        const pct = netProgress() != null ? netProgress() : 0;
        btn.textContent = (beta ? 'Loading ' : 'Downloading ') + pct + '%';
      } else if (st === 'ready' || (beta ? _stoat.ready : ((typeof _maiaReady !== 'undefined') && _maiaReady))) {
        clearInterval(tick);
        btn.textContent = 'Ready ✓';
        setTimeout(play, 500);
      } else if (st === 'error') {
        clearInterval(tick);
        span.textContent = beta ? '⚠ Stoat download failed — open the Bot Builder to retry.'
                                : '⚠ Maia download failed — open the Bot Builder to retry.';
        btn.disabled = false; btn.style.opacity = ''; btn.style.cursor = 'pointer';
        btn.textContent = 'Play anyway';
        btn.onclick = play;
      }
    }, 500);
  };
}

// After session restore, so an explicitly-followed link beats whatever the last
// visit happened to leave behind.
window.addEventListener('load', function () {
  setTimeout(botCheckShareUrl, 700);
});
