// bot-lite (the small Node runner) against a stand-in Lichess: two bots in one
// process play games at once, answer the chat, and a dropped bot comes back.
//
// Run with the dev server up on :3100 (about two minutes):
//   node scripts/verify-bot-lite.mjs
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOCK_PORT = 3198;
const HUMAN = { id: 'testhuman', name: 'TestHuman', rating: 1600 };
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const BOTS = [1, 2, 3].map(n => ({ id: 'bmlite' + n, name: 'BMLite' + n, title: 'BOT', rating: 1500 }));
const ACCOUNTS = { lip_lite_1: BOTS[0], lip_lite_2: BOTS[1] };
// The third plays several games at once (bot-lite/desk.mjs); added later.
const MANY = BOTS.splice(2, 1)[0];
const PEOPLE = [HUMAN, ...[2, 3, 4].map(n => ({ id: 'human' + n, name: 'Human' + n, rating: 1500 }))];

let pass = 0, fail = 0;
function check(ok, label, extra) {
  if (ok) { pass++; console.log('  ✓ ' + label); }
  else { fail++; console.log('  ✗ ' + label + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { if (await fn()) return true; } catch (e) {} await sleep(250); }
  if (label) console.log('    (timed out waiting for ' + label + ')');
  return false;
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-lite-test-'));
process.env.BM_BOTS_DIR = path.join(TMP, 'bots');
process.env.BM_SITE = 'http://localhost:3100';
process.env.BM_LICHESS_API = 'http://localhost:' + MOCK_PORT;
const { Host, readBots, notPlain, host, gamesFor } = await import('../bot-lite/runner.mjs');
const { loadSite } = await import('../bot-lite/page.mjs');

// ── Chess rules for the stand-in: the app's own core, run in a vm ──────────
const core = { document: { getElementById: () => null }, indActive: () => false, console };
vm.createContext(core);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', '20-chess-core.js'), 'utf8'), core);
const sqOf = s => core.fileRankToSq(s);
const nameOf = i => core.sqName(i);

// ── The stand-in Lichess: what a hosted bot touches, and a random opponent ──
const M = { eventStreams: new Set(), challenges: {}, games: {}, accountFails: 0 };
let seq = 0;
function cors(res, code, type) {
  res.writeHead(code, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Content-Type': type || 'application/json',
  });
}
function json(res, code, obj) { cors(res, code); res.end(JSON.stringify(obj)); }
function line(res, obj) { try { res.write(JSON.stringify(obj) + '\n'); } catch (e) {} }
function sendEvent(ev, who) { for (const r of M.eventStreams) if (r.who === who) line(r, ev); }

function newChallenge(o) {
  const id = 'ch' + (++seq);
  const c = {
    id, status: 'created', direction: 'in', challenger: o.from || HUMAN, destUser: o.to,
    variant: { key: 'standard' }, rated: false, speed: 'blitz',
    timeControl: { type: 'clock', limit: o.limit || 180, increment: 2 }, color: o.color || 'random',
  };
  M.challenges[id] = { c, opts: o.opts || {}, declined: null, accepted: false };
  sendEvent({ type: 'challenge', challenge: c }, o.to);
  return id;
}
function newGame(ch) {
  const id = ch.c.id;
  const tc = ch.c.timeControl;
  const g = {
    id, botWhite: ch.c.color === 'black', opts: ch.opts, opp: ch.c.challenger,
    clock: { initial: tc.limit * 1000, increment: tc.increment * 1000 },
    wtime: tc.limit * 1000, btime: tc.limit * 1000,
    bd: core.parseFen(START), turn: 'w', cst: { wK: true, wQ: true, bK: true, bQ: true }, ep: -1,
    moves: [], status: 'started', winner: null, streams: new Set(), botPosts: [], refused: [], chat: [], oppBusy: false,
  };
  M.games[id] = g;
  return g;
}
const botLetter = g => g.botWhite ? 'w' : 'b';
function state(g) {
  const st = { type: 'gameState', moves: g.moves.join(' '), wtime: g.wtime, btime: g.btime,
    winc: g.clock.increment, binc: g.clock.increment, status: g.status, wdraw: false, bdraw: false };
  if (g.winner) st.winner = g.winner;
  return st;
}
function full(g) {
  return { type: 'gameFull', id: g.id, variant: { key: 'standard' }, speed: 'blitz', rated: false,
    white: g.botWhite ? g.bot : g.opp, black: g.botWhite ? g.opp : g.bot,
    initialFen: 'startpos', clock: g.clock, state: state(g) };
}
function broadcast(g) {
  const st = state(g);
  for (const r of g.streams) line(r, st);
  if (g.status !== 'started') {
    for (const r of g.streams) { try { r.end(); } catch (e) {} }
    g.streams.clear();
  }
}
function finish(g, status, winner) {
  if (g.status !== 'started') return;
  g.status = status; g.winner = winner || null;
  broadcast(g);
}
function play(g, uci) {
  const from = sqOf(uci.slice(0, 2)), to = sqOf(uci.slice(2, 4));
  const p = g.bd[from];
  if (!p || p.color !== g.turn || !core.legalMovesFor(from, g.bd, g.ep, g.cst).includes(to)) return false;
  const ne = core.computeEP(from, to, g.bd);
  g.cst = core.updateCastling(from, to, p, g.cst);
  g.bd = core.applyMove(from, to, g.bd, g.ep, uci[4] ? uci[4].toUpperCase() : 'Q');
  g.ep = ne;
  g.turn = g.turn === 'w' ? 'b' : 'w';
  g.moves.push(uci);
  if (!core.allLegalMoves(g.bd, g.turn, g.ep, g.cst).length) {
    if (core.inCheck(g.bd, g.turn)) { g.status = 'mate'; g.winner = g.turn === 'w' ? 'black' : 'white'; }
    else g.status = 'stalemate';
  }
  return true;
}
function opponentTurn(g) {
  if (g.oppBusy || g.status !== 'started' || g.turn === botLetter(g)) return;
  g.oppBusy = true;
  setTimeout(() => {
    g.oppBusy = false;
    if (g.status !== 'started' || g.turn === botLetter(g)) return;
    if (g.opts.resignAtPly != null && g.moves.length >= g.opts.resignAtPly) { finish(g, 'resign', g.botWhite ? 'white' : 'black'); return; }
    const all = core.allLegalMoves(g.bd, g.turn, g.ep, g.cst);
    const mv = all[Math.floor(Math.random() * all.length)];
    const p = g.bd[mv.from];
    play(g, nameOf(mv.from) + nameOf(mv.to) + (p.piece === 'P' && (mv.to < 8 || mv.to >= 56) ? 'q' : ''));
    broadcast(g);
  }, 300);
}
function readBody(req) {
  return new Promise(r => { let b = ''; req.on('data', d => b += d); req.on('end', () => r(b)); });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { cors(res, 204); res.end(); return; }
  const who = (req.headers.authorization === 'Bearer lip_lite_3' && MANY) || ACCOUNTS[(req.headers.authorization || '').replace('Bearer ', '')];
  if (!who) { json(res, 401, { error: 'No such token' }); return; }
  const p = new URL(req.url, 'http://x').pathname;
  let m;
  if (req.method === 'GET' && p === '/api/account') {
    if (M.accountFails > 0) { M.accountFails--; json(res, 500, { error: 'Stand-in outage' }); return; }
    json(res, 200, { id: who.id, username: who.name, title: 'BOT', count: { all: 0 } });
    return;
  }
  if (req.method === 'GET' && p === '/api/stream/event') {
    cors(res, 200, 'application/x-ndjson');
    res.who = who;
    M.eventStreams.add(res);
    const ka = setInterval(() => { try { res.write('\n'); } catch (e) {} }, 3000);
    req.on('close', () => { clearInterval(ka); M.eventStreams.delete(res); });
    for (const g of Object.values(M.games)) if (g.status === 'started' && g.bot === who)
      line(res, { type: 'gameStart', game: { gameId: g.id, id: g.id, opponent: g.opp } });
    return;
  }
  if (req.method === 'POST' && (m = p.match(/^\/api\/challenge\/(\w+)\/(accept|decline)$/))) {
    const ch = M.challenges[m[1]];
    if (!ch) { json(res, 404, { error: 'Not found' }); return; }
    if (m[2] === 'decline') { ch.declined = new URLSearchParams(await readBody(req)).get('reason') || 'generic'; json(res, 200, { ok: true }); return; }
    ch.accepted = true;
    const g = newGame(ch);
    g.bot = who;
    ch.gameId = g.id;
    json(res, 200, { ok: true });
    setTimeout(() => sendEvent({ type: 'gameStart', game: { gameId: g.id, id: g.id, opponent: g.opp } }, who), 100);
    return;
  }
  if (req.method === 'GET' && (m = p.match(/^\/api\/bot\/game\/stream\/(\w+)$/))) {
    const g = M.games[m[1]];
    if (!g) { json(res, 404, { error: 'Not found' }); return; }
    cors(res, 200, 'application/x-ndjson');
    line(res, full(g));
    if (g.status !== 'started') { res.end(); return; }
    g.streams.add(res);
    const ka = setInterval(() => { try { res.write('\n'); } catch (e) {} }, 3000);
    req.on('close', () => { clearInterval(ka); g.streams.delete(res); });
    opponentTurn(g);
    return;
  }
  if (req.method === 'POST' && (m = p.match(/^\/api\/bot\/game\/(\w+)\/(.+)$/))) {
    const g = M.games[m[1]];
    if (!g) { json(res, 404, { error: 'Not found' }); return; }
    const mv = m[2].match(/^move\/(\w+)$/);
    if (mv) {
      g.botPosts.push(mv[1]);
      if (g.status !== 'started' || g.turn !== botLetter(g) || !play(g, mv[1])) { g.refused.push(mv[1]); json(res, 400, { error: 'Refused' }); return; }
      json(res, 200, { ok: true });
      broadcast(g);
      opponentTurn(g);
      return;
    }
    if (m[2] === 'chat') g.chat.push(new URLSearchParams(await readBody(req)).get('text'));
    json(res, 200, { ok: true });
    return;
  }
  json(res, 404, { error: 'Not found ' + p });
});
await new Promise(r => server.listen(MOCK_PORT, r));

// A plain Maia bot, as Blundermind-M3 is saved.
const CFG = { type: 'botConfig', engine: 'maia3', elo: 1500, maia3Temp: 1, color: 'random', hardFloorCp: 1000,
  convictionPct: 0, blindConviction: false, timingMode: 'fixed', fixedDelayMs: 300, premoveEnabled: false,
  openingBook: false, takebackLimit: 10, lichessMatchRating: true, lichessMatchOffset: 0,
  lichessCommands: ['think', 'temp', 'degrade'] };
fs.mkdirSync(process.env.BM_BOTS_DIR, { recursive: true });
Object.keys(ACCOUNTS).forEach((token, i) => fs.writeFileSync(path.join(process.env.BM_BOTS_DIR, 'bot' + (i + 1) + '.json'),
  JSON.stringify({ account: BOTS[i].name, lichess: { token, bots: false, speeds: { blitz: true } },
    // The second times its moves as M3 does (think auto, from Maia's own odds).
    lastBot: { v: 1, ts: Date.now(), cfg: i ? Object.assign({}, CFG, { timingMode: 'complexity', cplxBaseMode: 'clock', behavBlink: true }) : CFG } })));

const logs = [];
const realLog = console.log;
console.log = (...a) => { const t = a.join(' '); logs.push(t); if (process.env.VERBOSE || !/^\d{4}-/.test(t)) realLog(...a); };

let hosts = [], timer = null;
try {
  const bots = readBots();
  check(bots.length === 2 && bots.every(b => !notPlain(b)), 'reads two plain Maia bots', bots.map(b => b.name));
  check(notPlain({ lastBot: { cfg: Object.assign({}, CFG, { blindConviction: true }) } }) !== null, 'and would refuse a personality bot');
  const site = await loadSite('http://localhost:3100', path.join(TMP, 'cache'));
  hosts = bots.map(b => new Host(b, () => site));
  for (const h of hosts) h.open();
  timer = setInterval(() => hosts.forEach(h => h.tick()), 2000);
  const state = h => h.probe() || {};
  await until(() => hosts.every(h => state(h).state === 'waiting' && state(h).ready), 60000, 'both waiting');
  check(hosts.every(h => state(h).state === 'waiting' && state(h).ready) && M.eventStreams.size === 2, 'both connect and are ready', hosts.map(state));
  const cfg = hosts[0].page.eval('JSON.stringify(window._lastAppliedBotConfig || {})');
  check(JSON.parse(cfg).timingMode === 'fixed' && JSON.parse(cfg).lichessMatchRating === true, 'each plays its own saved bot', cfg.slice(0, 200));

  const ch = BOTS.map((b, i) => newChallenge({ to: b, color: i ? 'black' : 'white', opts: { resignAtPly: 24 } }));
  await until(() => ch.every(c => M.challenges[c].gameId), 15000, 'accepts');
  const games = ch.map(c => M.games[M.challenges[c].gameId]);
  check(games.every(Boolean), 'both accept a challenge at the same time');
  await until(() => games[0].moves.length >= 4 && games[0].chat.length >= 2, 30000, 'game under way');
  for (const r of games[0].streams) line(r, { type: 'chatLine', room: 'player', username: HUMAN.name, text: 'temp 0' });
  await until(() => games[0].chat.some(t => /temp 0/i.test(t) && !/temp 0-/.test(t)), 15000, 'a chat reply');
  check(games[0].chat.some(t => /temp 0/i.test(t) && !/temp 0-/.test(t)), 'a chat command is answered', games[0].chat);
  await until(() => games.every(g => g.status !== 'started'), 90000, 'both games to finish');
  check(games.every(g => (g.status === 'resign' || g.status === 'mate') && g.botPosts.length >= 6 && !g.refused.length), 'both games are played out with no refused move',
    games.map(g => ({ status: g.status, posts: g.botPosts.length, refused: g.refused })));

  // Stockfish, which a plain Maia bot wants only now and then (a draw offer).
  const ev = await Promise.race([hosts[0].page.eval('sfInit().then(() => sfGetComplexity("' + START + '")).then(r => r && r.eval)'), sleep(15000).then(() => 'hung')]);
  check(typeof ev === 'number', 'Stockfish answers when asked', ev);

  // Lichess turns one away: the runner opens its page again, the other stays.
  const old = hosts[0].page;
  hosts[0].retryMs = 2000;
  M.accountFails = 1;
  hosts[0].open('test: reconnect');
  hosts[0].retryMs = 2000;
  await until(() => logs.some(l => /bot1\] Not connected \(Lichess answered 500/.test(l)), 20000, 'the error');
  await until(() => state(hosts[0]).state === 'waiting', 30000, 'the retry');
  check(hosts[0].page !== old && state(hosts[0]).state === 'waiting' && state(hosts[1]).state === 'waiting', 'a bot Lichess turned away tries again');
  await until(() => M.eventStreams.size === 2, 10000);
  check(M.eventStreams.size === 2, 'and no old connection is left open', M.eventStreams.size);
  check(!logs.some(l => /page error|Unhandled|Uncaught/.test(l)), 'no errors from the pages', logs.filter(l => /page error|Unhandled|Uncaught/.test(l)).slice(0, 5));
  realLog('    memory with two bots: ' + Math.round(process.memoryUsage().rss / 1e6) + ' MB');

  // ── One bot, several games at once ──────────────────────────────────────
  clearInterval(timer);
  for (const h of hosts) h.close();
  await until(() => M.eventStreams.size === 0, 10000);
  check(gamesFor('blundermind-m3', { BM_GAMES_BLUNDERMIND_M3: '5' }) === 5 && gamesFor('blundermind-m3', {}) === 1,
    'games at once comes from BM_GAMES_<NAME>, 1 unless said');
  const bot = Object.assign({}, bots[0], { name: 'many', lichess: { token: 'lip_lite_3', bots: false, speeds: { blitz: true, classical: true } } });
  const desk = host(bot, () => site, 3);
  hosts = [desk];
  await desk.open();
  timer = setInterval(() => desk.tick(), 2000);
  await until(() => M.eventStreams.size === 1, 20000, 'the desk');
  check(desk.tables.every(t => desk.ready(t)) && M.eventStreams.size === 1, 'three tables, one event stream to Lichess', M.eventStreams.size);

  // Together, so the desk has to share them out; one is longer than 45 minutes.
  const three = [0, 1, 2].map(i => newChallenge({ to: MANY, from: PEOPLE[i], limit: i === 2 ? 3600 : 180, color: i === 1 ? 'black' : 'white' }));
  await until(() => three.every(c => M.challenges[c].gameId), 20000, 'three accepts');
  const live = () => three.map(c => M.games[M.challenges[c].gameId]);
  check(three.every(c => M.challenges[c].accepted), 'three challenges at once are all accepted, a one-hour game among them',
    three.map(c => M.challenges[c].declined));
  await until(() => live().every(g => g && g.botPosts.length >= 2), 30000, 'moves in all three');
  check(live().every(g => g.botPosts.length >= 2 && !g.refused.length), 'and all three are being played',
    live().map(g => g && g.botPosts.length));
  const fourth = newChallenge({ to: MANY, from: PEOPLE[3] });
  await until(() => M.challenges[fourth].declined, 10000, 'the fourth');
  check(M.challenges[fourth].declined === 'later', 'a fourth is declined with "later"', M.challenges[fourth].declined);

  const say = (g, text) => { for (const r of g.streams) line(r, { type: 'chatLine', room: 'player', username: g.opp.name, text }); };
  const [a] = live();
  say(a, 'next 10+5');
  await sleep(4000);
  check(!a.chat.some(t => /next 10|challenge/i.test(t)), '"next" is not offered or taken', a.chat);
  say(a, 'temp 0.5');
  await until(() => a.chat.some(t => /temp set to 0\.5/i.test(t)), 15000, 'the reply');
  // Their table is taken by someone else first, so the rematch lands elsewhere.
  const tableOf = id => desk.tables.find(t => desk.game(t) === id);
  const first = tableOf(a.id), others = live().slice(1);
  for (const g of others) finish(g, 'resign', g.botWhite ? 'white' : 'black');
  finish(a, 'resign', a.botWhite ? 'white' : 'black');
  await until(() => desk.tables.every(t => !desk.busy(t)), 15000, 'free tables');
  const take = async from => {
    const c = newChallenge({ to: MANY, from });
    await until(() => M.challenges[c].gameId && tableOf(M.challenges[c].gameId), 20000, 'a game for ' + from.name);
    return M.games[M.challenges[c].gameId];
  };
  // Force the move: hold their old table.
  first.held = { id: 'test', until: Date.now() + 20000 };
  const again = await take(PEOPLE[0]);
  first.held = null;
  check(tableOf(again.id) !== first, 'the rematch is at another table');
  await until(() => again.chat.some(t => /ELO set to/.test(t)), 15000, 'the greeting');
  check(again.chat.some(t => /ELO set to.*temp 0\.5/.test(t)), 'and the temp they asked for came with them', again.chat.filter(t => /ELO set to/.test(t)));

  // Lichess drops the event stream: the desk comes back, and nothing is lost.
  const posted = again.botPosts.length;
  for (const r of M.eventStreams) r.destroy();
  M.eventStreams.clear();
  await until(() => M.eventStreams.size === 1, 20000, 'the desk again');
  await until(() => again.botPosts.length > posted, 20000, 'play to go on');
  const busy = desk.tables.filter(t => desk.busy(t)).length;
  check(M.eventStreams.size === 1 && again.botPosts.length > posted && busy === 1,
    'a lost event stream is reopened, and the game stays at one table',
    { streams: M.eventStreams.size, posted, now: again.botPosts.length, busy, status: again.status });
  finish(again, 'resign', again.botWhite ? 'white' : 'black');
  check(!logs.some(l => /page error|Unhandled|Uncaught|Could not handle/.test(l)), 'no errors from the tables',
    logs.filter(l => /page error|Unhandled|Uncaught|Could not handle/.test(l)).slice(0, 5));
  realLog('    memory after the three-table bot: ' + Math.round(process.memoryUsage().rss / 1e6) + ' MB');
} catch (e) {
  fail++;
  console.log('  ✗ threw: ' + (e && e.stack || e));
} finally {
  clearInterval(timer);
  for (const h of hosts) h.close();
  server.close();
  server.closeAllConnections();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
}
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
