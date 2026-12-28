// A stand-in browser page for one bot: the site's own scripts, loaded into
// jsdom, with the two things a browser gives them that Node does not — the
// Maia and Stockfish workers — provided here. Nothing about how a bot plays is
// written in this folder.
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { spawn } from 'child_process';
import { JSDOM, VirtualConsole } from 'jsdom';
import ort from 'onnxruntime-node';

// ── What the site serves ────────────────────────────────────────────────────
// Fetched once when the runner starts, and kept in cacheDir so a restart does
// not download Maia again.
// The network is shared by every page, and by a later load of the site.
const sessions = new Map();

export async function siteBuild(site) {
  const r = await fetch(site + '/', { signal: AbortSignal.timeout(30000) });
  if (!r.ok) return null;
  return (/<meta name="bm-build" content="([^"]*)"/.exec(await r.text()) || [])[1] || null;
}

export async function loadSite(site, cacheDir) {
  fs.mkdirSync(cacheDir, { recursive: true });
  // Stockfish's script is CommonJS, inside a folder that is not.
  fs.writeFileSync(path.join(cacheDir, 'package.json'), '{"type":"commonjs"}\n');
  const get = async url => {
    const r = await fetch(site + url);
    if (!r.ok) throw new Error(url + ' answered ' + r.status);
    return Buffer.from(await r.arrayBuffer());
  };
  const keep = async (url, name, fresh) => {
    const file = path.join(cacheDir, name);
    if (fresh || !fs.existsSync(file)) {
      fs.writeFileSync(file + '.part', await get(url));
      fs.renameSync(file + '.part', file);
    }
    return file;
  };
  const html = (await get('/')).toString('utf8');
  const build = (/<meta name="bm-build" content="([^"]*)"/.exec(html) || [])[1] || 'unknown';
  // The page's own name for Maia's network, so a new model is picked up.
  const model = (/MAIA3_MODEL_URL\s*=\s*'([^']+)'/.exec(html) || [])[1];
  if (!model) throw new Error('the page names no Maia model');
  const modelFile = await keep(model, path.basename(model));
  await keep('/stockfish.js', 'stockfish.js', true);
  await keep('/stockfish.wasm', 'stockfish.wasm', true);
  const data = {};
  for (const f of ['/data/all_moves_maia3.json', '/data/all_moves_maia3_reversed.json', '/data/eco.tsv']) {
    try { data[f] = await get(f); } catch (e) { if (f.endsWith('.json')) throw e; }
  }
  // Every inline script, in page order. The page is parsed (a search for
  // "<script" would be misled by the word in a comment), the scripts are taken
  // out, and they are run when a bot's page is opened.
  const parsed = new JSDOM(html);
  const doc = parsed.window.document;
  const scripts = [];
  for (const el of doc.querySelectorAll('script')) {
    // Compiled once, and run in every bot's page.
    if (!el.src && !/json/.test(el.type)) scripts.push(new vm.Script(el.textContent, { filename: 'page-script-' + scripts.length + '.js' }));
    el.remove();
  }
  for (const el of doc.querySelectorAll('style, link')) el.remove();
  const markup = parsed.serialize();
  parsed.window.close();
  const session = sessions.get(modelFile) || await ort.InferenceSession.create(modelFile, {
    // With ONNX Runtime's graph rewrites on, loading the 8-bit network crashes
    // the process (seen on Windows, ORT 1.26).
    graphOptimizationLevel: 'disabled',
    intraOpNumThreads: 1, interOpNumThreads: 1,
    // Smaller and steadier: no memory arena held between moves.
    enableCpuMemArena: false, enableMemPattern: false,
  });
  sessions.set(modelFile, session);
  return { site, build, markup, scripts, data, session, cacheDir };
}

// ── The workers ─────────────────────────────────────────────────────────────
class MaiaWorker {
  constructor(site) { this.site = site; this.dead = false; }
  _say(data) { setImmediate(() => { if (!this.dead && this.onmessage) this.onmessage({ data }); }); }
  async postMessage(m) {
    if (m.type === 'init' || m.type === 'download') { this._say({ type: 'status', status: 'ready', version: '3-int8' }); return; }
    if (m.type !== 'inference') return;
    try {
      const n = m.batchSize, t = (a, dims) => new ort.Tensor('float32', Float32Array.from(new Float32Array(a)), dims);
      const r = await this.site.session.run({
        tokens: t(m.tokens, [n, 64, 12]), elo_self: t(m.eloSelfs, [n]), elo_oppo: t(m.eloOppos, [n]),
      });
      const copy = a => Float32Array.from(a).buffer;
      this._say({ type: 'inference-result', id: m.id, logitsMove: copy(r.logits_move.data), logitsValue: copy(r.logits_value.data) });
    } catch (e) {
      this._say({ type: 'error', id: m.id, message: e.message || String(e) });
    }
  }
  terminate() { this.dead = true; }
}

// Stockfish runs as its own small process, and only while it is wanted: a
// plain Maia bot asks it next to nothing (a draw offer, the start-up timing).
const SF_IDLE_MS = 60000;
class StockfishWorker {
  constructor(site) { this.file = path.join(site.cacheDir, 'stockfish.js'); this.proc = null; this.options = new Map(); this.dead = false; }
  _say(line) { if (!this.dead && this.onmessage) this.onmessage({ data: line }); }
  _start() {
    const p = spawn(process.execPath, [this.file], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.proc = p;
    this.searching = false;
    this.skip = 0;
    let buf = '';
    p.stdout.on('data', d => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        // The answers to this class's own replay are not the page's.
        if (this.skip && line === 'readyok') { this.skip--; continue; }
        if (line.startsWith('bestmove')) { this.searching = false; this._rest(); }
        this._say(line);
      }
    });
    p.on('error', e => { if (this.onerror) this.onerror(e); });
    p.on('exit', () => { if (this.proc === p) this.proc = null; });
    p.stdin.on('error', () => {});
    for (const l of this.options.values()) p.stdin.write(l + '\n');
    if (this.position) p.stdin.write(this.position + '\n');
  }
  _rest() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => { if (!this.searching) this._stop(); }, SF_IDLE_MS);
  }
  _stop() { clearTimeout(this.idle); if (this.proc) { this.proc.kill(); this.proc = null; } }
  postMessage(cmd) {
    if (this.dead) return;
    const opt = /^setoption name (.+?) value /.exec(cmd);
    if (opt) this.options.set(opt[1], cmd);
    if (cmd.startsWith('position ')) this.position = cmd;
    if (!this.proc) {
      // Nothing to wake it for: answer the handshake here.
      if (cmd === 'uci') { setImmediate(() => this._say('uciok')); return; }
      if (cmd === 'isready') { setImmediate(() => this._say('readyok')); return; }
      if (!cmd.startsWith('go')) return;
      this._start();
      if (!this.proc) return;
    }
    if (cmd.startsWith('go')) { this.searching = true; clearTimeout(this.idle); }
    this.proc.stdin.write(cmd + '\n');
  }
  terminate() { this.dead = true; this._stop(); }
}

// ── A page ──────────────────────────────────────────────────────────────────
// Any canvas call does nothing and answers with something harmless.
function blankContext() {
  const answer = () => context;
  const context = new Proxy(function () {}, {
    get: (t, k) => {
      if (k === 'data') return new Uint8ClampedArray(4);
      if (k === 'width' || k === 'height') return 0;
      if (k === Symbol.toPrimitive) return () => 0;
      return answer;
    },
    set: () => true,
    apply: () => context,
  });
  return context;
}

// `route(url, init, signal)` may answer a request of the page's in Lichess's
// place (desk.mjs); `setup` is run once the page's scripts have loaded.
export function openPage(site, { url, items, onLog, onDialog, route, setup }) {
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('log', (...a) => onLog('log', a.join(' ')));
  virtualConsole.on('info', (...a) => onLog('log', a.join(' ')));
  virtualConsole.on('error', (...a) => onLog('error', a.join(' ')));
  virtualConsole.on('jsdomError', e => onLog('error', (e.detail && e.detail.stack) || e.message));
  const workers = [];
  // Node's fetch knows nothing of the window: closing the page has to cut its
  // Lichess streams itself.
  const gone = new AbortController();
  const dom = new JSDOM(site.markup, {
    url, runScripts: 'outside-only', virtualConsole,
    beforeParse(w) {
      for (const k of Object.keys(items)) w.localStorage.setItem(k, items[k]);
      w.fetch = (input, init) => {
        const u = new URL(String(input), url);
        if (u.origin === new URL(url).origin && site.data[u.pathname]) return Promise.resolve(new Response(site.data[u.pathname]));
        const signal = init && init.signal ? AbortSignal.any([init.signal, gone.signal]) : gone.signal;
        return (route && route(u, init, signal)) || fetch(u, Object.assign({}, init, { signal }));
      };
      for (const k of ['Response', 'Request', 'Headers', 'AbortController', 'AbortSignal', 'TextDecoder', 'TextEncoder', 'structuredClone']) w[k] = globalThis[k];
      w.Worker = function (src) {
        const worker = String(src).includes('maia') ? new MaiaWorker(site) : new StockfishWorker(site);
        workers.push(worker);
        return worker;
      };
      w.HTMLCanvasElement.prototype.getContext = () => blankContext();
      w.HTMLCanvasElement.prototype.toDataURL = () => '';
      w.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
      w.requestAnimationFrame = fn => w.setTimeout(() => fn(w.performance.now()), 100);
      w.cancelAnimationFrame = id => w.clearTimeout(id);
      w.ResizeObserver = w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
      const quiet = () => Promise.resolve();
      w.HTMLMediaElement.prototype.play = quiet;
      w.HTMLMediaElement.prototype.pause = () => {};
      w.HTMLElement.prototype.scrollIntoView = () => {};
      w.scrollTo = () => {};
      Object.defineProperty(w.document, 'hidden', { get: () => false });
      Object.defineProperty(w.document, 'visibilityState', { get: () => 'visible' });
      // Nobody is here to answer one; the page asks only before giving up a game.
      w.confirm = m => { onDialog(m); return true; };
      w.alert = m => onDialog(m);
      w.prompt = (m, d) => d || '';
    },
  });
  const w = dom.window;
  // Real scripts, not eval: the page's top-level lets have to be shared between
  // its script tags, and seen by what is asked of the page later.
  const context = dom.getInternalVMContext();
  const run = code => vm.runInContext(code, context);
  for (const script of site.scripts) {
    try { script.runInContext(context); } catch (e) { onLog('error', 'script: ' + (e.stack || e.message)); }
  }
  if (setup) run(setup);
  return {
    window: w,
    eval: run,
    close() {
      gone.abort();
      for (const x of workers) x.terminate();
      w.close();
    },
  };
}
