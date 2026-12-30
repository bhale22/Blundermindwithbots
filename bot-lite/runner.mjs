// Hosts plain Maia bots on Lichess in one small Node process: each bot gets a
// stand-in page running the site's own code (page.mjs), and all of them share
// one copy of Maia. The bot files and BM_BOT_<NAME> variables are the ones
// bot-runner/ uses, and are made with it (setup, env).
//
//   node bot-lite/runner.mjs            host every bot in bot-runner/bots/ and
//                                       every BM_BOT_<NAME> variable
//   node bot-lite/runner.mjs a b        host only the bots named
//
// A bot plays one game at a time unless BM_GAMES_<NAME> says more (desk.mjs).
//
// Environment: BM_SITE (default https://blundermindchess.com), BM_BOTS_DIR,
// BM_CACHE_DIR (default bot-lite/cache), and for tests BM_LICHESS_API.
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { loadSite, siteBuild, openPage } from './page.mjs';
import { Desk } from './desk.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOTS_DIR = path.resolve(process.env.BM_BOTS_DIR || path.join(HERE, '..', 'bot-runner', 'bots'));
const CACHE_DIR = path.resolve(process.env.BM_CACHE_DIR || path.join(HERE, 'cache'));
const SITE = (process.env.BM_SITE || 'https://blundermindchess.com').replace(/\/+$/, '');
const LICHESS_API = process.env.BM_LICHESS_API || '';

const TICK_MS = 15000;
const LOAD_LIMIT_MS = 3 * 60000;
const CONNECTING_LIMIT_MS = 5 * 60000;
const RETRY_FIRST_MS = 60000;
const RETRY_MAX_MS = 30 * 60000;
const REFRESH_MS = 24 * 3600000;
const DEPLOY_CHECK_MS = 10 * 60000;   // has the site been deployed again?
const MAX_GAMES = 10;

const SEEN = { bm_welcomed: '1', bm_landingSeen: '1', bm_bottour: '1' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
function log(who, text) {
  console.log(new Date().toISOString().replace('T', ' ').slice(0, 19) + '  ' + (who ? '[' + who + '] ' : '') + text);
}

// What a plain Maia bot is. Anything else needs Stockfish beside every move
// and belongs in bot-runner's browser.
export function notPlain(bot) {
  const c = bot.lastBot.cfg;
  const set = o => Object.values(o || {}).some(v => +v);
  if (c.engine !== 'maia3') return 'its engine is ' + c.engine + ', not Maia 3';
  if (c.blindConviction || +c.convictionPct) return 'it uses Conviction';
  if (+c.optimizePct) return 'it uses Optimize';
  if (set(c.attractorValues) || set(c.pieceValues) || (c.customControls || []).length) return 'it has personality settings';
  return null;
}

// ── Bot files ── (the same as bot-runner's)
const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const ENV_RE = /^BM_BOT_([A-Za-z0-9_]{1,40})$/;
export function readBots() {
  const found = new Map();
  const add = (name, from, text) => {
    try {
      if (!NAME_RE.test(name)) throw new Error('names are letters, digits, - and _ only');
      let d;
      try { d = JSON.parse(text.startsWith('{') ? text : Buffer.from(text, 'base64').toString('utf8')); }
      catch (e) { throw new Error('not a bot file, ' + text.length + ' characters'); }
      if (!d.lichess || !d.lichess.token) throw new Error('no token in it');
      if (!d.lastBot || !d.lastBot.cfg) throw new Error('no bot config in it');
      found.set(name, Object.assign({ name }, d));
    } catch (e) {
      log(null, 'Skipping ' + from + ': ' + e.message);
    }
  };
  if (fs.existsSync(BOTS_DIR)) {
    for (const f of fs.readdirSync(BOTS_DIR).filter(f => f.endsWith('.json')).sort()) {
      add(f.slice(0, -5), f, fs.readFileSync(path.join(BOTS_DIR, f), 'utf8').trim());
    }
  }
  for (const k of Object.keys(process.env).sort()) {
    const m = ENV_RE.exec(k);
    if (m) add(m[1].toLowerCase(), k, process.env[k].trim());
  }
  return [...found.values()];
}

// Games at once: BM_GAMES_BLUNDERMIND_M3=5 for blundermind-m3; 1 unless said.
export function gamesFor(name, env = process.env) {
  const n = Math.trunc(+env['BM_GAMES_' + name.toUpperCase().replace(/-/g, '_')]);
  return n > 1 ? Math.min(n, MAX_GAMES) : 1;
}

function items(bot) {
  return Object.assign({}, SEEN, {
    bm_lichessBot: JSON.stringify(Object.assign({}, bot.lichess, { auto: true })),
    bm_lastBot: JSON.stringify(bot.lastBot),
  });
}
function pageUrl() {
  return SITE + '/?lichess' + (LICHESS_API ? '&lichessApi=' + encodeURIComponent(LICHESS_API) : '');
}

// What the page says about itself.
const PROBE = `(typeof lbState === 'undefined' ? null : JSON.stringify({
  state: lbState, note: lbStateNote, account: lbAccount ? lbAccount.username : null,
  live: lichessGameLive(), ready: _lbEnginesReady(), bot: botGenerateName() }))`;

export class Host {
  // `table` (desk.mjs): this page is one of several for the bot.
  constructor(bot, current, table = {}, label = bot.name) {
    this.bot = bot;
    this.name = label;
    this.table = table;
    this.current = current;   // () => the site as last loaded
    this.page = null;
  }
  log(text) { log(this.name, text); }

  open(why) {
    this.close();
    if (why) this.log(why);
    this.site = this.current();
    this.loadedAt = this.stateSince = Date.now();
    this.state = null;
    this.saidBot = false;
    this.saidNote = '';
    this.page = openPage(this.site, {
      url: pageUrl(), items: items(this.bot), route: this.table.route, setup: this.table.setup,
      onLog: (kind, t) => {
        if (t.startsWith('[lichess] ')) this.log(t.slice(10));
        else if (kind === 'error') this.log('page error: ' + t.slice(0, 300));
      },
      onDialog: m => this.log('Dialog (accepted): ' + m),
    });
  }
  probe() {
    try { const s = this.page.eval(PROBE); return s && JSON.parse(s); }
    catch (e) { this.log('page error: ' + e.message); return null; }
  }

  tick() {
    const s = this.probe();
    const now = Date.now();
    if (!s) {
      if (now - this.loadedAt > LOAD_LIMIT_MS) this.open('The page never finished loading — opening it again');
      return;
    }
    if (s.state !== this.state) { this.state = s.state; this.stateSince = now; }
    const inState = now - this.stateSince;
    if (s.state === 'waiting' || s.state === 'playing') {
      this.retryMs = RETRY_FIRST_MS;
      if (!this.saidBot) { this.saidBot = true; this.log('Plays as ' + s.bot + (s.account ? ' on @' + s.account : '')); }
      if (this.ready !== s.ready) {
        this.ready = s.ready;
        this.log(s.ready ? 'Engines ready — accepting challenges' : 'Loading engines');
      }
      // Not while a challenge or game handed to it is still on its way.
      if (s.state === 'waiting' && !s.live && !(this.busy && this.busy())) {
        if (this.site !== this.current()) this.open('The site has been deployed again — loading the new build between games');
        else if (now - this.loadedAt > REFRESH_MS) this.open('Daily refresh between games');
      }
      return;
    }
    if (s.live) return;   // a game on the board is the bridge's to recover
    if (s.state === 'connecting' && inState < CONNECTING_LIMIT_MS) return;
    this.retryMs = this.retryMs || RETRY_FIRST_MS;
    const why = s.state === 'error' ? (s.note || 'error').replace(/\.$/, '') : s.state === 'off' ? 'the page let go' : 'still connecting';
    if (why !== this.saidNote) { this.saidNote = why; this.log('Not connected (' + why + ') — trying again in ' + Math.round(this.retryMs / 60000) + ' min'); }
    if (inState >= this.retryMs) {
      this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
      this.open('Trying again');
    }
  }
  close() {
    if (!this.page) return;
    if (this.table.beforeClose) this.table.beforeClose();
    this.page.close();
    this.page = null;
  }
}

// One bot: a page of its own, or a desk with a page for each game.
export function host(bot, current, games = gamesFor(bot.name)) {
  if (games === 1) return new Host(bot, current);
  log(bot.name, 'Playing up to ' + games + ' games at once');
  return new Desk({
    bot, games, api: LICHESS_API || 'https://lichess.org', log: t => log(bot.name, t),
    makeHost: (label, table) => new Host(bot, current, table, label),
  });
}

async function main(only) {
  let bots = readBots().filter(b => !only.length || only.includes(b.name));
  bots = bots.filter(b => {
    const why = notPlain(b);
    if (why) log(b.name, 'Not hosted here: ' + why + ' (use bot-runner/ for it)');
    return !why;
  });
  if (!bots.length) {
    log(null, 'No plain Maia bots to host (bot files in ' + BOTS_DIR + ' or BM_BOT_<NAME> variables)');
    return 1;
  }
  // A failure inside one bot's page must not take the others down.
  process.on('unhandledRejection', e => log(null, 'Unhandled: ' + (e && e.stack || e)));
  process.on('uncaughtException', e => log(null, 'Uncaught: ' + (e && e.stack || e)));

  let site;
  for (let wait = 5000; !site; wait = Math.min(wait * 2, 5 * 60000)) {
    try { site = await loadSite(SITE, CACHE_DIR); }
    catch (e) { log(null, 'Could not load ' + SITE + ' (' + e.message + ') — trying again in ' + wait / 1000 + ' s'); await sleep(wait); }
  }
  log(null, 'Site build ' + site.build + ' — hosting ' + bots.map(b => b.name + (b.account ? ' (@' + b.account + ')' : '')).join(', '));
  const hosts = bots.map(b => host(b, () => site));
  const stop = sig => { log(null, sig + ': closing'); for (const h of hosts) h.close(); process.exit(0); };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  for (const h of hosts) { await h.open(); await sleep(1000); }

  let checked = Date.now();
  for (;;) {
    await sleep(TICK_MS);
    for (const h of hosts) h.tick();
    if (Date.now() - checked < DEPLOY_CHECK_MS) continue;
    checked = Date.now();
    try {
      const build = await siteBuild(SITE);
      if (build && build !== site.build) {
        site = await loadSite(SITE, CACHE_DIR);
        log(null, 'New site build ' + site.build);
      }
    } catch (e) { log(null, 'Could not check the site: ' + e.message); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(code => process.exit(code));
}
