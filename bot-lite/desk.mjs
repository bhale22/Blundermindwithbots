// Several games at once for one bot. The site's page plays one game, so the bot
// gets one page per game ("tables"), and this desk stands between them and
// Lichess: it holds the account's one event stream, and hands each challenge
// and game to a free table as if that table's own stream had brought it.
// Everything else a table does (its game stream, moves, chat) goes to Lichess
// directly. Nothing about how the bot plays is written here.

// What a player asks for in the chat, which the page remembers by opponent.
// A rematch can land on another table, so these move with the player.
const CHOICES = ['lbRatingChoices', 'lbBudgetChoices', 'lbThinkChoices', 'lbTempChoices',
  'lbDegradeChoices', 'lbBookChoices', 'lbTakebackChoices'];
const HELD_MS = 30000;            // a table waits this long for what it was handed
const KEEPALIVE_MS = 5000;        // the page gives up on a silent stream at 25 s
const SILENT_MS = 25000;          // and so does the desk, on Lichess's

// With more than one table nobody waits in line, so "next", its rematch limits
// and its longest clock are switched off in each table's page.
export const NO_LINE = `if (typeof lbqChat === 'function') {
  lbqChat = () => false; lbqRefuses = () => false;
  lbqInvite = lbqAccepted = lbqStarting = lbqFinished = () => {};
  LBQ_MAX_CLOCK_S = Infinity;
}`;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const idOf = g => g.gameId || g.id;

// The event stream one table's page reads.
class Feed {
  constructor() { this.out = new Set(); }
  get open() { return this.out.size > 0; }
  push(ev) {
    const bytes = new TextEncoder().encode(JSON.stringify(ev) + '\n');
    for (const c of this.out) c.enqueue(bytes);
  }
  response(signal) {
    let ctl, beat;
    const drop = () => { clearInterval(beat); this.out.delete(ctl); };
    const body = new ReadableStream({
      start: c => {
        ctl = c;
        this.out.add(c);
        c.enqueue(new TextEncoder().encode('\n'));
        beat = setInterval(() => c.enqueue(new TextEncoder().encode('\n')), KEEPALIVE_MS);
        signal.addEventListener('abort', () => {
          if (!this.out.has(c)) return;
          drop();
          c.error(new DOMException('aborted', 'AbortError'));
        });
      },
      cancel: drop,
    });
    return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } });
  }
}

export class Desk {
  // makeHost(label, { route, setup, beforeClose }) → a Host for one table.
  constructor({ bot, games, api, makeHost, log }) {
    this.bot = bot;
    this.api = new URL(api);
    this.log = log;
    this.queue = [];               // games with no table yet
    this.choices = new Map();      // opponent id → { map name: value }
    this.owner = new Map();        // opponent id → the table that has them now
    this.stopped = new AbortController();
    this.tables = [];
    for (let i = 0; i < games; i++) {
      const table = { n: i + 1, feed: new Feed(), held: null };
      table.host = makeHost(bot.name + '#' + table.n, {
        route: (u, init, signal) => this.route(table, u, init, signal),
        setup: NO_LINE,
        beforeClose: () => this.keep(table),
      });
      table.host.busy = () => !!table.held;
      this.tables.push(table);
    }
  }

  async open() {
    for (const t of this.tables) { t.host.open(); await sleep(1000); }
    // Challenges are not asked for until there is someone to take them.
    for (let i = 0; i < 120 && !this.tables.every(t => this.ready(t)); i++) await sleep(500);
    if (this.stopped.signal.aborted) return;
    this.log(this.tables.filter(t => this.ready(t)).length + ' of ' + this.tables.length + ' tables ready');
    this.timer = setInterval(() => this.settle(), 500);
    this.listen();
  }
  tick() { for (const t of this.tables) t.host.tick(); }
  close() {
    this.stopped.abort();
    clearInterval(this.timer);
    for (const t of this.tables) t.host.close();
  }

  // ── The tables ────────────────────────────────────────────────────────────
  ask(t, code) {
    try { return t.host.page ? t.host.page.eval(code) : null; }
    catch (e) { return null; }
  }
  ready(t) {
    return t.feed.open && this.ask(t, `typeof lbState !== 'undefined' && lbWantConnected && _lbEnginesReady()`) === true;
  }
  busy(t) { return this.ask(t, '!!(lbGame || lbAccepting || lbStarting)') !== false; }
  game(t) { return this.ask(t, 'lbGame ? lbGame.id : null'); }
  // A table with nothing on, the player's own if it is free.
  free(opp) {
    const open = this.tables.filter(t => !t.held && this.ready(t) && !this.busy(t));
    return open.find(t => t === this.owner.get(opp)) || open[0] || null;
  }
  // Lets go of a table that has what it was handed, and places waiting games.
  settle() {
    for (const t of this.tables) {
      if (t.held && (this.game(t) === t.held.id || Date.now() > t.held.until)) t.held = null;
    }
    this.queue = this.queue.filter(ev => !this.seat(ev));
  }
  hand(t, id, opp, ev) {
    if (opp) this.move(opp, t);
    t.held = { id, opp, until: Date.now() + HELD_MS };
    t.feed.push(ev);
  }

  // ── Chat choices ──────────────────────────────────────────────────────────
  read(t, opp) {
    const json = this.ask(t, `JSON.stringify([${CHOICES.map(m => `${m}.get(${JSON.stringify(opp)})`)}, lbTipped.has(${JSON.stringify(opp)})])`);
    return json ? JSON.parse(json) : null;
  }
  write(t, opp, values) {
    const who = JSON.stringify(opp);
    // A choice not made comes through JSON as null.
    const set = CHOICES.map((m, i) => values[i] === null ? `${m}.delete(${who})` : `${m}.set(${who}, ${JSON.stringify(values[i])})`);
    if (values[CHOICES.length]) set.push(`lbTipped.add(${who})`);
    this.ask(t, set.join(';'));
  }
  move(opp, t) {
    const from = this.owner.get(opp);
    if (from && from !== t) {
      const now = this.read(from, opp);
      if (now) this.choices.set(opp, now);
    }
    if (from !== t && this.choices.has(opp)) this.write(t, opp, this.choices.get(opp));
    this.owner.set(opp, t);
  }
  // A table's page is about to be replaced: what its players chose is kept.
  keep(t) {
    for (const [opp, owner] of this.owner) {
      if (owner !== t) continue;
      const now = this.read(t, opp);
      if (now) this.choices.set(opp, now);
      this.owner.delete(opp);
    }
    t.held = null;
  }

  // ── What a table's page asks of Lichess ───────────────────────────────────
  route(t, u, init, signal) {
    if (u.origin !== this.api.origin) return null;
    if (u.pathname === '/api/stream/event') return Promise.resolve(t.feed.response(signal));
    const m = /^\/api\/challenge\/(\w+)\/(accept|decline)$/.exec(u.pathname);
    if (!m) return null;
    const let_go = () => { if (t.held && t.held.id === m[1]) t.held = null; };
    return fetch(u, Object.assign({}, init, { signal })).then(r => {
      if (m[2] === 'decline' || !r.ok) let_go();
      return r;
    }, e => { let_go(); throw e; });
  }

  // ── Lichess's event stream ────────────────────────────────────────────────
  post(path, body) {
    return fetch(new URL(path, this.api), {
      method: 'POST', body, signal: AbortSignal.timeout(20000),
      headers: { Authorization: 'Bearer ' + this.bot.lichess.token, 'Content-Type': 'application/x-www-form-urlencoded' },
    }).catch(e => this.log('Could not reach Lichess: ' + e.message));
  }
  seat(ev) {
    const id = idOf(ev.game), opp = ev.game.opponent && ev.game.opponent.id;
    // The table that was handed the challenge (a game takes its id), or has the
    // game already; failing that, one still waiting on this player.
    const t = this.tables.find(t => (t.held && t.held.id === id) || this.game(t) === id) ||
      this.tables.find(t => opp && t.held && t.held.opp === opp) || this.free(opp);
    if (t) this.hand(t, id, opp, ev);
    return !!t;
  }
  on(ev) {
    if (ev.type === 'gameStart' && ev.game) {
      this.queue = this.queue.filter(q => idOf(q.game) !== idOf(ev.game));
      if (!this.seat(ev)) this.queue.push(ev);
    } else if (ev.type === 'challenge' && ev.challenge && ev.challenge.direction !== 'out') {
      const c = ev.challenge, opp = c.challenger && c.challenger.id;
      if (this.tables.some(t => t.held && t.held.id === c.id)) return;   // Lichess repeats it on reconnecting
      const t = this.free(opp);
      if (t) this.hand(t, c.id, opp, ev);
      else {
        this.log('All tables busy — declined ' + ((c.challenger && c.challenger.name) || 'a challenge'));
        this.post('/api/challenge/' + c.id + '/decline', 'reason=later');
      }
    } else if (ev.type === 'challengeCanceled' && ev.challenge) {
      const t = this.tables.find(t => t.held && t.held.id === ev.challenge.id);
      if (t) { t.feed.push(ev); t.held = null; }
    }
  }
  async listen() {
    let wait = 1000;
    while (!this.stopped.signal.aborted) {
      const quiet = new AbortController();
      let dog;
      const heard = () => { clearTimeout(dog); dog = setTimeout(() => quiet.abort(), SILENT_MS); };
      try {
        heard();
        const res = await fetch(new URL('/api/stream/event', this.api), {
          headers: { Authorization: 'Bearer ' + this.bot.lichess.token, Accept: 'application/x-ndjson' },
          signal: AbortSignal.any([quiet.signal, this.stopped.signal]),
        });
        if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status });
        const text = new TextDecoder();
        let buf = '';
        for await (const chunk of res.body) {
          heard();
          wait = 1000;
          buf += text.decode(chunk, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try { this.on(JSON.parse(line)); }
            catch (e) { this.log('Could not handle an event: ' + e.message); }
          }
        }
      } catch (e) {
        if (this.stopped.signal.aborted) break;
        if (e.status === 401) { this.log('Lichess rejected this token'); wait = RETRY_REJECTED_MS; }
        else {
          if (e.status === 429) wait = Math.max(wait, 60000);
          this.log('Event stream lost (' + (e.message || e) + ') — reconnecting');
        }
      } finally {
        clearTimeout(dog);
      }
      await sleep(wait);
      wait = Math.min(wait * 2, Math.max(30000, wait));
    }
  }
}
const RETRY_REJECTED_MS = 30 * 60000;
