// ── Spoken moves and hidden pieces (Dec 2026) ───────────────────────────
// For blindfold play and players who cannot see the board. The browser's own
// voice reads each move as it is made, from the SAN executeMove records.
// Two more preferences ride along: how squares are pronounced, and whether
// the pieces are drawn. All three are dropdowns in Board settings, off /
// plain / shown by default. The clock never waits for the voice.

const SPEECH_FILES = {
  // "a" alone is read as the article, so the plain style spells it out.
  plain: { a:'ay', b:'B', c:'C', d:'D', e:'E', f:'F', g:'G', h:'H' },
  nato:  { a:'alpha', b:'bravo', c:'charlie', d:'delta', e:'echo', f:'foxtrot', g:'golf', h:'hotel' },
  anna:  { a:'anna', b:'bella', c:'cesar', d:'david', e:'eva', f:'felix', g:'gustav', h:'hector' },
};
const SPEECH_PIECES = { K:'King', Q:'Queen', R:'Rook', B:'Bishop', N:'Knight' };

// SAN → the words to say. Pure, so the tests can read it under Node.
function speechText(san, style){
  const files = SPEECH_FILES[style] || SPEECH_FILES.plain;
  const suffix = /#$/.test(san) ? ', checkmate' : /\+$/.test(san) ? ', check' : '';
  const s = String(san).replace(/[+#!?]+$/, '');
  if(s === 'O-O')   return 'Castles kingside' + suffix;
  if(s === 'O-O-O') return 'Castles queenside' + suffix;
  const m = s.match(/^([KQRBN])?([a-h])?([1-8])?(x)?([a-h])([1-8])(?:=([QRBN]))?$/);
  if(!m) return s + suffix;
  const [, piece, fromFile, fromRank, takes, file, rank, promo] = m;
  const words = [];
  if(piece) words.push(SPEECH_PIECES[piece]);
  if(piece && (fromFile || fromRank)){
    words.push('from');
    if(fromFile) words.push(files[fromFile]);
    if(fromRank) words.push(fromRank);
  } else if(fromFile){
    words.push(files[fromFile]);   // the capturing pawn's file
  }
  if(takes) words.push('takes'); else if(piece && (fromFile || fromRank)) words.push('to');
  words.push(files[file], rank);
  return words.join(' ') + (promo ? ', promotes to ' + SPEECH_PIECES[promo].toLowerCase() : '') + suffix;
}

// "Stalemate — Draw! ½-½" → "Stalemate. Draw!"
function speechResultText(msg){
  return String(msg || '').replace(/½-½|1-0|0-1|[♔-♟]/g, '').replace(/\s*—\s*/g, '. ').trim();
}

function _speechPref(id, fallback){
  const el = (typeof document !== 'undefined') && document.getElementById(id);
  return (el && el.value) || fallback;
}
function speechAvailable(){
  return typeof window !== 'undefined' && !!window.speechSynthesis &&
         typeof window.SpeechSynthesisUtterance === 'function';
}
function speechMode(){ return !blindfoldOn() ? 'off' : speechAvailable() ? _speechPref('selSpeech', 'off') : 'off'; }
// ── Which voice ─────────────────────────────────────────────────────────
// A device's default voice is often its oldest one, so "Automatic" picks the
// best-sounding English voice by name; the dropdown lists them all.
function speechVoiceScore(v){
  let n = 0;
  if(/natural|neural/i.test(v.name)) n += 8;          // Edge
  if(/premium|enhanced|siri/i.test(v.name)) n += 6;   // Apple's downloads
  if(/google/i.test(v.name)) n += 4;                  // Chrome, Android
  if(/samantha|daniel|karen|moira/i.test(v.name)) n += 2;
  if(/^en[-_]US/i.test(v.lang)) n += 1;
  if(/compact|eloquence|espeak/i.test(v.name + ' ' + (v.voiceURI || ''))) n -= 6;
  return n;
}
function speechEnglishVoices(){
  if(!speechAvailable() || !window.speechSynthesis.getVoices) return [];
  return window.speechSynthesis.getVoices()
    .filter(v => /^en([-_]|$)/i.test(v.lang))
    .sort((a, b) => speechVoiceScore(b) - speechVoiceScore(a) || a.name.localeCompare(b.name));
}
// The saved name, kept apart from the dropdown: voices arrive late, and a
// saved one must not be lost to an empty list.
let _speechVoiceName = '';
function speechVoice(){
  const all = speechEnglishVoices();
  return all.find(v => v.name === _speechVoiceName) || all[0] || null;
}
function fillSpeechVoices(){
  const el = document.getElementById('selVoice');
  if(!el) return;
  const all = speechEnglishVoices();
  el.length = 1;   // keep "Automatic"
  for(const v of all) el.add(new Option(v.name.replace(/^Microsoft /, '').replace(/ - English.*$/, ''), v.name));
  el.value = all.some(v => v.name === _speechVoiceName) ? _speechVoiceName : '';
}
function saveSpeechVoice(){
  _speechVoiceName = document.getElementById('selVoice').value;
  try{ localStorage.setItem('bm_voiceName', _speechVoiceName); }catch(e){}
  window.speechSynthesis.cancel();
  speechSay(speechText('Nf3', _speechPref('selSquareNames', 'plain')));
}

function speechSay(text){
  if(!speechAvailable() || !text) return;
  const u = new SpeechSynthesisUtterance(text);
  const voice = speechVoice();
  if(voice) u.voice = voice;
  u.rate = Number(_speechPref('selSpeechRate', '1.25')) || 1;
  u.lang = voice ? voice.lang : 'en-US';   // the words are English whatever the device's language
  window.speechSynthesis.speak(u);
}

// Things that happen which are not moves: offers, results, the opponent coming
// and going. Said to anyone using speech in either direction.
let _announcing = 0;
function speechEventsOn(){
  return speechAvailable() && speechMode() !== 'off';
}
function _speechQueue(text){
  const u = new SpeechSynthesisUtterance(text);
  const voice = speechVoice();
  if(voice) u.voice = voice;
  u.rate = Number(_speechPref('selSpeechRate', '1.25')) || 1;
  u.lang = voice ? voice.lang : 'en-US';
  _announcing++;
  u.onend = u.onerror = () => { _announcing = Math.max(0, _announcing - 1); };
  window.speechSynthesis.speak(u);
}
function speechEvent(text){ if(speechEventsOn()) _speechQueue(text); }
// An offer that can be answered by voice (33-voice.js presses the button).
function speechOffer(text){
  const answer = typeof voiceMode === 'function' && voiceMode() !== 'off';
  speechEvent(text + (answer ? '. Say accept or decline' : ''));
  // Not being read to: a chirp points at the offer on screen.
  if(answer && !speechEventsOn()) voiceChirp(1);
}
// The result, once a game. Called by the watcher below, and by the review
// that opens on a finished bot game and clears the result before it looks.
let _speechTold = '';
function speechResult(){
  if(!gameOver || !gameOverMsg) return;
  const key = gameMovesAlgebraic.length + gameOverMsg, text = speechResultText(gameOverMsg);
  if(key === _speechTold) return;
  _speechTold = key;
  setTimeout(() => speechEvent(text), 20);   // after the move that ended it
}
function speechChat(text){
  if(!blindfoldOn() || !speechAvailable() || _speechPref('selReadChat', 'off') !== 'on') return;
  _speechQueue('Chat: ' + String(text).slice(0, 200));
}

// Pieces come back once the game is over, and in review.
function blindfoldOn(){ return _speechPref('selBlindfold', 'off') === 'on'; }
function piecesHidden(){
  return blindfoldOn() && _speechPref('selPieces', 'shown') === 'hidden' && !gameOver && !inReplay;
}

// "Opponent's" means moves not made by the person at this screen. With no bot
// and no opponent, both sides are theirs, so every move is read.
function _speechWanted(color){
  const mode = speechMode();
  if(mode === 'off') return false;
  if(mode === 'both') return true;
  const versus = (typeof botActive !== 'undefined' && botActive) ||
                 (typeof mpInGame === 'function' && mpInGame());
  return !versus || color !== playerColor();
}

let _speechBatch = [];

// Called by executeMove. Spoken a tick later: a rejoin or restore plays the
// whole game in one go, and only its last move is worth hearing.
function speechOnMove(san, color, passant){
  if(!san) return;
  // A castle's notation has no "+"; say it anyway.
  const check = /^O-O(-O)?$/.test(san) && typeof inCheck === 'function' && inCheck(board, turn);
  _speechBatch.push({ san, color, passant, check, live: !inReplay });
  if(_speechBatch.length > 1) return;
  setTimeout(() => {
    const batch = _speechBatch; _speechBatch = [];
    const moves = batch.length > 2 ? batch.slice(-1) : batch;
    // Whether it was live when played: the review that opens on a finished bot
    // game must not swallow the last move.
    const wanted = moves.filter(m => m.live && _speechWanted(m.color));
    if(!wanted.length) return;
    // Never fall behind the game: drop what is still waiting to be read.
    // An offer or a chat message still waiting is not dropped.
    if(window.speechSynthesis.pending && !_announcing) window.speechSynthesis.cancel();
    const style = _speechPref('selSquareNames', 'plain');
    wanted.forEach(m => speechSay((typeof voiceReadback === 'function' && voiceReadback(m.san, m.color)) ||
      (typeof voiceShortReply === 'function' && voiceShortReply(m.san, m.color)) ||
      speechText(m.san, style) + (m.passant ? ', en passant' : '') + (m.check ? ', check' : '')));
  }, 0);
}

// The Hear last move buttons and the R key. Either side's move, whatever the
// Announce moves choice: asking is asking.
function speechRepeat(){
  if(!speechAvailable()) return;
  window.speechSynthesis.cancel();
  const san = gameMovesAlgebraic.length ? gameMovesAlgebraic[gameMovesAlgebraic.length - 1] : null;
  speechSay(san ? speechText(san, _speechPref('selSquareNames', 'plain')) : 'No moves yet');
  if(san && gameOver) speechSay(speechResultText(gameOverMsg));
}

function syncSpeechButtons(){
  const show = speechMode() !== 'off';
  const el = document.getElementById('speechRepeatBtn');
  if(el) el.style.display = show ? '' : 'none';
}

const _SPEECH_PREFS = [['selBlindfold', 'bm_blindfold'], ['selSpeechRate', 'bm_speechRate'], ['selSpeech', 'bm_speech'], ['selSquareNames', 'bm_squareNames'], ['selPieces', 'bm_pieces'], ['selReadChat', 'bm_readChat']];
function saveSpeechPrefs(changed){
  for(const [id, key] of _SPEECH_PREFS){
    const el = document.getElementById(id);
    if(el) try{ localStorage.setItem(key, el.value); }catch(e){}
  }
  syncSpeechButtons();
  if(changed === 'pieces'){
    if(typeof clearGhostPieces === 'function') clearGhostPieces();
    render();
  } else if(changed === 'chat'){
    if(_speechPref('selReadChat', 'off') === 'on') speechChat('messages will be read aloud');
  } else if(speechMode() !== 'off'){
    // Speaking from the tap itself is also what lets an iPhone talk later.
    window.speechSynthesis.cancel();
    speechSay(changed === 'names' ? speechText('Nf3', _speechPref('selSquareNames', 'plain')) : 'Announcing moves');
  } else if(speechAvailable()){
    window.speechSynthesis.cancel();
  }
}

// One tap for the set-up that has worked best (Ben, Dec 2026). The voice is
// Chrome's UK female, or the nearest one the browser has.
function useRecommendedBlindfold(){
  const set = (id, v) => { const el = document.getElementById(id); if(el && !el.disabled) el.value = v; };
  set('selBlindfold', 'on');
  set('selSpeech', 'both');
  set('selSpeechRate', '1.25');
  set('selSquareNames', 'plain');
  set('selVoiceMoves', 'on');
  set('selVoiceConfirm', 'off');
  set('selVoiceDelay', '3');
  set('selVoiceClips', 'no');
  set('selPieces', 'shown');
  const all = speechEnglishVoices();
  const voice = all.find(v => v.name === 'Google UK English Female') ||
    all.find(v => /^en[-_]GB/i.test(v.lang) && /female|sonia|libby|maisie|hazel|susan|serena|kate|martha|stephanie/i.test(v.name));
  _speechVoiceName = voice ? voice.name : '';
  try{ localStorage.setItem('bm_voiceName', _speechVoiceName); }catch(e){}
  if(speechAvailable()) fillSpeechVoices();
  saveVoicePrefs();
  saveSpeechPrefs('mode');
  if(typeof clearGhostPieces === 'function') clearGhostPieces();
  render();
  bfSync();
  const note = document.getElementById('bfRecommendedNote');
  if(note){
    note.textContent = voice ? 'Recommended settings are on.'
      : 'Recommended settings are on. This browser has no UK English female voice, so Voice is Automatic.';
    note.style.display = '';
  }
}

// The buttons of the Blindfold & voice window, drawn from the hidden selects.
function bfSync(){
  document.getElementById('blindfoldPanel').classList.toggle('bf-off', !blindfoldOn());
  document.querySelectorAll('#blindfoldPanel .bf-seg[data-for]').forEach(box => {
    const el = document.getElementById(box.dataset.for);
    if(!box.children.length) for(const o of el.options){
      const b = document.createElement('button');
      b.type = 'button'; b.dataset.value = o.value; b.textContent = o.text;
      b.onclick = () => {
        el.value = o.value;
        // Choosing something to hide, hear or say means wanting it now.
        const wakes = ['selPieces', 'selSpeech', 'selVoiceMoves', 'selReadChat'].includes(el.id) &&
          !['shown', 'off'].includes(o.value) && !blindfoldOn();
        if(wakes) document.getElementById('selBlindfold').value = 'on';
        el.dispatchEvent(new Event('change'));
        if(wakes) saveBlindfoldSwitch();
        bfSync();
      };
      box.appendChild(b);
    }
    // Always asking leaves nothing for a correction window to do.
    const idle = box.dataset.for === 'selVoiceDelay' && _speechPref('selVoiceConfirm', 'off') === 'always';
    for(const b of box.children){
      b.setAttribute('aria-pressed', String(b.dataset.value === el.value));
      b.disabled = el.disabled || idle;
    }
  });
}
// The one switch over pieces, spoken moves and voice moves. Off leaves every
// choice as it was, ready for next time.
function saveBlindfoldSwitch(){
  const val = id => document.getElementById(id).value;
  // Switched on with nothing chosen would do nothing at all.
  if(val('selBlindfold') === 'on' && val('selPieces') === 'shown' &&
     val('selSpeech') === 'off' && val('selVoiceMoves') === 'off' && val('selReadChat') === 'off'){ useRecommendedBlindfold(); return; }
  saveVoicePrefs();
  saveSpeechPrefs('pieces');
  if(!blindfoldOn() && speechAvailable()) window.speechSynthesis.cancel();
  bfSync();
}
// Before there was a switch, any of the three being set meant it was in use.
function _blindfoldOldPrefs(){
  try{
    if(localStorage.getItem('bm_blindfold')) return;
    const used = [['bm_pieces', 'shown'], ['bm_speech', 'off'], ['bm_voiceMoves', 'off']]
      .some(([key, idle]) => (localStorage.getItem(key) || idle) !== idle);
    if(used) localStorage.setItem('bm_blindfold', 'on');
  }catch(e){}
}
function bfShow(popId, button){
  const pop = document.getElementById(popId);
  pop.hidden = !pop.hidden;
  button.setAttribute('aria-expanded', String(!pop.hidden));
}

function initSpeech(){
  _blindfoldOldPrefs();
  for(const [id, key] of _SPEECH_PREFS){
    const el = document.getElementById(id);
    let v = null; try{ v = localStorage.getItem(key); }catch(e){}
    if(el && v && [...el.options].some(o => o.value === v)) el.value = v;
  }
  if(!speechAvailable()){
    const el = document.getElementById('selSpeech');
    if(el){ el.value = 'off'; el.disabled = true; el.title = 'This browser cannot speak'; }
  }
  syncSpeechButtons();
  try{ _speechVoiceName = localStorage.getItem('bm_voiceName') || ''; }catch(e){}
  if(speechAvailable()){
    fillSpeechVoices();
    if(window.speechSynthesis.addEventListener) window.speechSynthesis.addEventListener('voiceschanged', fillSpeechVoices);
  }
  if(piecesHidden()) render();   // the board was drawn before this file ran
  // A saved "on" has had no tap yet this visit; an iPhone stays silent until
  // one has spoken.
  document.addEventListener('pointerdown', () => {
    if(speechMode() !== 'off' && !window.speechSynthesis.speaking) speechSay(' ');
  }, { once: true });
  document.addEventListener('keydown', e => {
    if((e.key !== 'r' && e.key !== 'R') || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const t = e.target;
    if(t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if(speechMode() !== 'off') speechRepeat();
  });
  // Games end in many places (resign, flag, agreed draw, the server); one
  // watcher reads the result and brings hidden pieces back for all of them.
  let wasOver = gameOver;
  setInterval(() => {
    if(gameOver === wasOver) return;
    wasOver = gameOver;
    if(_speechPref('selPieces', 'shown') === 'hidden') render();
    speechResult();
    if(!gameOver && !inReplay && !gameMovesAlgebraic.length) _speechTold = '';
  }, 250);
}

// Here, not with the other startup loads in 30-board-ui.js: the constants
// above do not exist until this file runs.
if(typeof document !== 'undefined') initSpeech();
