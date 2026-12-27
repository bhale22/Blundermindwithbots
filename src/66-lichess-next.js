// ══════════════════════════════════════════════════════════════════════════════
// LICHESS BOT — "next 10+5": a line of people waiting for the bot
// ══════════════════════════════════════════════════════════════════════════════
// One board, one game at a time, so somebody who keeps rematching keeps everyone
// else out. A player or spectator types "next 10+5" in the chat of the game the
// bot is playing (the only chat Lichess shows a bot), and when that game is over
// the bot challenges them. StoatBot does the same (stoatbot/nextgame.py): keep
// the wording and the rules alike.
//
// While somebody waits: bullet and blitz opponents may rematch until 40 minutes
// after their first game began, slower ones once, after a game under 20 minutes.
// Challenges sent this way are casual, like every game these bots play.
//
// Sending a challenge needs a token with the challenge:write permission (the Bot
// Builder's link includes it; tokens made before Dec 2026 may lack it).

const LBQ_MAX_WAITING = 3;
const LBQ_ASK_MS = 5 * 60 * 1000;           // how long an answer to "what time control?" is expected
const LBQ_QUICK_S = 480;                    // start + 40 × increment below this: bullet or blitz
let LBQ_MAX_CLOCK_S = 45 * 60;              // longest game accepted, minutes per side: start + 40 × increment
let LBQ_QUICK_RUN_MS = 40 * 60 * 1000;
let LBQ_REMATCH_UNDER_MS = 20 * 60 * 1000;
let LBQ_REMATCH_WAIT_MS = 30000;            // the last opponent's time to press Rematch
let LBQ_CHALLENGE_WAIT_MS = 60000;          // how long a challenge is held open

const LBQ_WHAT = 'Great, what time control? e.g. "next 10+5" or "next 15+0, ELO 1800, temp 1". Games here are casual.';
const LBQ_CONFIRM = 'Do you want the next game? Confirm with "next", or "next 10+5" to set the time control.';

let lbqWaiting = [];            // [{ id, name, secs, inc, chess960, cmd }]
let lbqAsked = new Map();       // id → { ask, at }: asked a question, not yet answered
let lbqOut = null;              // the challenge sent: the entry, plus { challenge, abort }
let lbqHeld = null;             // { id, until }: the last opponent may take their rematch
let lbqRuns = new Map();        // id → { count, ended, began }: games in a row
let lbqSettings = new Map();    // challenge id → entry, for the settings asked with it

const _lbqRe = {
  clock: /(^|[^\w.])(\d+(?:\.\d+)?|\.\d+|½|¼)\s*(?:\+\s*(\d+)|(?:minutes?|mins?)\b(?:\s*\+\s*(\d+))?)/,
  rated: /\b(rated|casual|unrated)\b/,
  variant: /(^|[^\w.])(960|chess960|standard)(?![\w.])/,
  settings: /(?:elo\s*\d[\d,]*|\d[\d,]*\s*elo|cp\s*\d+|\d+\s*cp\b|temp\s*[\d.]+|(?:think|time|speed)\s*(?:[\d.]+\s*s?\b|auto|mirror)|degrade\s*(?:on|off)|book\s*(?:on|off)|takebacks?\s*(?:on|off|\d+))/g,
  filler: /\b(game|match|please|pls|plz|blundermind|m3|bot|me|at|a|the|with|and|vs)\b|@[\w-]+|[?!.,;:-]/g,
  loose: /\bnext (game|match)\b|\b(start|play) (a |another )?(new )?(game|match)\b|\bplay me\b|^(@[\w-]+[ ,:]*)?challenge\b|\bchallenge (me|you|please|pls)\b|\b(send|can i|may i|i want|id like)\b.*\bchallenge\b/,
};

// A chat line → null (nothing to do with a next game), { kind: 'cancel' },
// { kind: 'loose' } when it may be asking for one, or { kind: 'next', ask } with
// whatever it spelled out. 'answer' is the same without the word "next": it only
// counts after the bot has asked.
function lbqRead(text) {
  const t = String(text || '').trim().toLowerCase().replace(/["'“”‘’]/g, '').split(/\s+/).join(' ');
  if (t === 'cancel' || t === 'next cancel' || t === 'cancel next') return { kind: 'cancel' };
  const saidNext = /^(@[\w-]+[ ,:]*)?next\b/.test(t);
  let rest = t.replace(/\bnext\b/g, ' ');
  const ask = {};
  const cut = m => { rest = rest.slice(0, m.index) + ' ' + rest.slice(m.index + m[0].length); };
  let m = _lbqRe.clock.exec(rest);
  if (m) {
    const minutes = m[2] === '½' ? 0.5 : m[2] === '¼' ? 0.25 : +m[2];
    ask.secs = Math.round(minutes * 60);
    ask.inc = +(m[3] || m[4] || 0);
    cut(m);
  }
  if ((m = _lbqRe.rated.exec(rest))) { ask.rated = m[1] === 'rated'; cut(m); }
  // Settings come out before the variant, so that "elo 960" is a rating.
  const settings = rest.match(_lbqRe.settings) || [];
  for (const s of settings) rest = rest.replace(s, ' ');
  if ((m = _lbqRe.variant.exec(rest))) {
    if (m[2] !== 'standard') ask.chess960 = true;
    cut(m);
  }
  if (settings.length) ask.settings = settings.map(s => s.replace(/^[\s,;]+|[\s,;]+$/g, '')).join(' ');
  if (!rest.replace(_lbqRe.filler, ' ').trim()) {
    if (saidNext) {
      // "next game?" asks; "next" and "next 10+5" say.
      if (!Object.keys(ask).length && t.replace(/[!. ]+$/, '') !== 'next') return { kind: 'loose' };
      return { kind: 'next', ask };
    }
    if (ask.secs != null || ask.rated != null) return { kind: 'answer', ask };
  }
  if (t.length <= 60 && _lbqRe.loose.test(t)) return { kind: 'loose' };
  return null;
}

const _lbqBusy = () => !!(lbGame || lbAccepting || lbStarting);
const _lbqQuick = g => !!g.clock && (g.clock.initial + 40 * g.clock.increment) / 1000 < LBQ_QUICK_S;
function _lbqRun(g) {
  const was = lbqRuns.get(g.opponent.id);
  return was && g.startedAt - was.ended < 120000 ? { count: was.count + 1, began: was.began } : { count: 1, began: g.startedAt };
}
// Bullet and blitz: rematches until the 40 minutes are up. Slower games: one, after a short game.
function _lbqRematchDue(g) {
  const run = _lbqRun(g), now = Date.now();
  return _lbqQuick(g) ? now - run.began < LBQ_QUICK_RUN_MS
    : run.count === 1 && now - g.startedAt < LBQ_REMATCH_UNDER_MS;
}

// A chat line from the game, either room. True when it was about a next game and
// has been answered, so it is not also read as a settings command.
function lbqChat(g, m) {
  const name = String(m.username || '');
  const uid = name.toLowerCase();
  const room = m.room === 'spectator' ? 'spectator' : 'player';
  if (!uid || uid === 'lichess' || (lbAccount && uid === lbAccount.id)) return false;
  if (room === 'player' && !(g.opponent && uid === g.opponent.id)) return false;
  const found = lbqRead(m.text);
  if (!found) return false;
  const say = text => _lbSay(g, '@' + name + ' ' + text, room);
  const now = Date.now();
  const q = lbqAsked.get(uid);
  const open = q && now - q.at < LBQ_ASK_MS ? q : null;
  const mine = lbqWaiting.find(e => e.id === uid);
  if (found.kind === 'cancel') {
    if (!mine && !open) return false;
    lbqAsked.delete(uid);
    if (mine) lbqWaiting.splice(lbqWaiting.indexOf(mine), 1);
    say('OK, no challenge from me.');
    return true;
  }
  if (found.kind === 'answer' && !open && !mine) return false;
  if (found.kind === 'loose') {
    lbqAsked.set(uid, { ask: open ? open.ask : {}, at: now });
    say(LBQ_CONFIRM);
    return true;
  }
  const was = mine ? { secs: mine.secs, inc: mine.inc, chess960: mine.chess960, settings: mine.settings } : {};
  const ask = Object.assign(was, open ? open.ask : {}, found.ask);
  if (ask.secs == null) {
    lbqAsked.set(uid, { ask, at: now });
    say(LBQ_WHAT);
    return true;
  }
  _lbqJoin(g, name, uid, ask, mine, say, room);
  return true;
}

function _lbqJoin(g, name, uid, ask, mine, say, room) {
  const { secs, inc } = ask;
  const estimate = secs + 40 * inc;
  if (!([0, 15, 30, 45, 60, 90].includes(secs) || (secs % 60 === 0 && secs <= 10800)) || inc > 60)
    return say('Lichess has no such clock. Try e.g. "next 10+5".');
  if (estimate > LBQ_MAX_CLOCK_S)
    return say('Too long for me: start + 40 x increment can be ' + LBQ_MAX_CLOCK_S / 60 + ' min at most. Try e.g. "next 15+10".');
  const speed = estimate < 30 ? 'ultraBullet' : estimate < 180 ? 'bullet' : estimate < 480 ? 'blitz' : estimate < 1500 ? 'rapid' : 'classical';
  if (!lbSettings.speeds[speed]) return say('I don\'t play ' + speed + '. Try e.g. "next 10+5".');
  if (ask.chess960 && !lbSettings.chess960) return say('I only play standard chess.');
  let cmd = null;
  if (ask.settings) {
    cmd = _lbParseCommand(ask.settings);
    if (!cmd) return say('I did not understand those settings. e.g. "next 10+5, ELO 1800, temp 1".');
  }
  // What this bot can't change is said now, not dropped quietly at the start.
  let cant = '';
  if (cmd && !_lbMatching()) { cmd = null; cant = LB_NO_COMMANDS; }
  else if (cmd) {
    const refused = LB_COMMANDS.filter(k => cmd[k] != null && !_lbOffers(k));
    if (refused.length) cant = _lbCantText(refused);
  }
  const entry = { id: uid, name, secs, inc, chess960: !!ask.chess960, settings: ask.settings, cmd };
  const playingThem = g.opponent && uid === g.opponent.id;
  if (mine) lbqWaiting[lbqWaiting.indexOf(mine)] = entry;
  else if (lbqOut && lbqOut.id === uid) return say('My challenge to you is already out: check your notifications.');
  else if (lbqWaiting.length >= LBQ_MAX_WAITING) return say('The line is full (' + LBQ_MAX_WAITING + ' waiting). Please ask again later.');
  else lbqWaiting.push(entry);
  lbqAsked.delete(uid);
  const what = 'casual ' + _lbTcText(secs, inc) + (entry.chess960 ? ' Chess960' : '');
  const note = ask.rated ? ' (I only play casual games)' : '';
  const place = lbqWaiting.indexOf(entry);
  if (place) say('You\'re number ' + (place + 1) + ' in line for a ' + what + ' challenge' + note + '.');
  else say('I\'ll send you a ' + what + ' challenge when this game finishes' + note + '.');
  if (!place && !playingThem && !g.ended && _lbqRematchDue(g)) {
    const who = g.opponent.name;
    if (_lbqQuick(g)) say('Quick games: ' + who + ' may keep rematching for ' + LBQ_QUICK_RUN_MS / 60000 + ' min, then it\'s your turn.');
    else {
      say('I always offer one rematch after games under 20 min, so we both play White.');
      _lbSay(g, 'I\'ll challenge you after that, or after this game if there\'s no rematch.', room);
    }
  }
  if (cant) _lbSay(g, cant, room);
  lbLog('Next game: ' + name + ' asked for ' + what);
}

// A game has ended. Holds the place for a rematch if somebody is waiting.
function lbqFinished(g) {
  const o = g.opponent;
  if (!o || !o.id) return;
  const played = g.local.length >= 2;
  if (!played) return;
  const due = _lbqRematchDue(g);
  const run = _lbqRun(g);
  lbqRuns.set(o.id, { count: run.count, began: run.began, ended: Date.now() });
  if (due && o.title !== 'BOT' && lbqWaiting.some(e => e.id !== o.id)) {
    lbqHeld = { id: o.id, until: Date.now() + LBQ_REMATCH_WAIT_MS };
    const offer = _lbqQuick(g) ? 'Rematches until your ' + LBQ_QUICK_RUN_MS / 60000 + ' min are up'
      : 'One rematch so we both play White';
    _lbSay(g, 'Good game! ' + offer + ': press Rematch within ' + LBQ_REMATCH_WAIT_MS / 1000 + ' s. Someone is waiting.');
  }
}

// Whether a challenge from this player has to wait for those already in line.
function lbqRefuses(uid) {
  if (lbqHeld && lbqHeld.id === uid && Date.now() < lbqHeld.until) return false;
  if (!lbqOut && lbqWaiting.length && lbqWaiting[0].id === uid) return false;
  return !!(lbqWaiting.length || lbqOut || (lbqHeld && Date.now() < lbqHeld.until));
}
// The bot has accepted this player's challenge.
function lbqAccepted(uid) {
  if (lbqHeld && lbqHeld.id === uid) lbqHeld = null;
  else lbqWaiting = lbqWaiting.filter(e => e.id !== uid);
}

// A game is starting: if the bot sent for it, the settings asked with it apply.
function lbqStarting(gameId) {
  const e = lbqSettings.get(gameId);
  if (!e) return;
  lbqSettings.delete(gameId);
  if (!e.cmd || !_lbMatching()) return;
  lbqKeepChoices(e.id, e.cmd);
}
// As _lbChatCommand keeps them, without its replies: the greeting states them.
function lbqKeepChoices(id, cmd) {
  const takes = k => cmd[k] != null && _lbOffers(k);
  if (cmd.elo != null) { lbRatingChoices.set(id, cmd.elo); if (cmd.cp == null) lbBudgetChoices.delete(id); }
  if (takes('cp')) lbBudgetChoices.set(id, Math.max(LB_CP_MIN, Math.min(LB_CP_MAX, cmd.cp)));
  if (takes('think') && cmd.think !== 'auto')
    lbThinkChoices.set(id, cmd.think === 'mirror' ? 'mirror' : Math.round(Math.max(0, Math.min(LB_THINK_MAX_S, cmd.think)) * 10) / 10);
  if (takes('temp') && cmd.temp !== 'auto') lbTempChoices.set(id, Math.round(Math.max(0, Math.min(_lbTempMax(), cmd.temp)) * 10) / 10);
  if (takes('degrade') && cmd.degrade !== 'auto') lbDegradeChoices.set(id, cmd.degrade === 'on');
  if (takes('book') && cmd.book !== 'auto') lbBookChoices.set(id, cmd.book === 'on');
  if (takes('takeback') && cmd.takeback !== 'auto')
    lbTakebackChoices.set(id, cmd.takeback === 'on' ? -1 : cmd.takeback === 'off' ? 0 : Math.max(0, Math.min(LB_TAKEBACK_MAX, cmd.takeback)));
}

// The invitation, to the spectators, at a game's start.
function lbqInvite(g) {
  setTimeout(() => {
    if (lbGame !== g || g.ended || !g.opponent) return;
    _lbSay(g, 'Type "next 10+5" here and I will send you a challenge when ' + g.opponent.name + ' and I are finished.', 'spectator');
  }, LB_GREET_DELAY_MS + 100);
}

function lbqReset() {
  if (lbqOut && lbqOut.abort) { try { lbqOut.abort.abort(); } catch (e) {} }
  lbqWaiting = []; lbqAsked.clear(); lbqHeld = null; lbqSettings.clear();
}

// Sends the next challenge once the board is free.
function lbqTick() {
  if (lbqHeld && Date.now() >= lbqHeld.until) lbqHeld = null;
  if (lbqOut || lbqHeld || !lbqWaiting.length || !lbWantConnected || lbState !== 'waiting' || _lbqBusy() || !_lbEnginesReady()) return;
  _lbqSend(lbqWaiting.shift());
}

// Holds the challenge open until it is answered or given up on. Not through
// _lbPost: the request stays open, and every other POST would wait behind it.
async function _lbqSend(entry) {
  const ctl = new AbortController();
  const out = lbqOut = Object.assign({ challenge: null, abort: ctl }, entry);
  const timer = setTimeout(() => ctl.abort(), LBQ_CHALLENGE_WAIT_MS);
  let result = null;
  try {
    const res = await fetch(_lbApiBase() + '/api/challenge/' + encodeURIComponent(out.id), {
      method: 'POST', signal: ctl.signal,
      headers: _lbHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }),
      body: new URLSearchParams({
        rated: 'false', 'clock.limit': String(out.secs), 'clock.increment': String(out.inc),
        color: 'random', variant: out.chess960 ? 'chess960' : 'standard', keepAliveStream: 'true',
      }).toString(),
    });
    if (res.status === 401 || res.status === 403) {
      lbLog('Next game: Lichess refused the challenge: this token cannot send challenges. Make a new token from the Bot Builder link (it includes the challenge permission) and connect with it.');
    } else if (!res.ok) {
      let data = null;
      try { data = await res.json(); } catch (e) {}
      lbLog('Next game: could not challenge ' + out.name + ': ' + ((data && data.error) || 'HTTP ' + res.status));
    } else {
      const reader = res.body.getReader(), dec = new TextDecoder();
      let buf = '';
      while (result === null) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          let msg = null;
          try { msg = JSON.parse(buf.slice(0, nl).trim()); } catch (e) {}
          buf = buf.slice(nl + 1);
          if (!msg) continue;
          const id = msg.id || (msg.challenge && msg.challenge.id);
          if (id && !out.challenge) {
            out.challenge = id;
            lbqSettings.set(id, out);
            lbLog('Next game: challenged ' + out.name);
          }
          if (msg.done) result = msg.done;
        }
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') lbLog('Next game: the challenge to ' + out.name + ' failed (' + (e.message || e) + ')');
  }
  clearTimeout(timer);
  if (result === 'accepted') {
    // Until its gameStart arrives, nobody else gets the board.
    if (!lbGame) {
      lbAccepting = out.challenge;
      setTimeout(() => { if (lbAccepting === out.challenge) lbAccepting = null; }, 20000);
    }
  } else if (out.challenge) {
    lbLog('Next game: ' + out.name + (result === 'declined' ? ' declined' : ' did not accept') + ' the challenge');
    lbqSettings.delete(out.challenge);
    _lbPost('/api/challenge/' + out.challenge + '/cancel', null, true);
  }
  if (lbqOut === out) lbqOut = null;
}

if (typeof setInterval === 'function') setInterval(() => { if (typeof lbSettings !== 'undefined' && lbSettings) lbqTick(); }, 500);
