'use strict';
// A number pad in front of the whole site, and the private Stoat model.
//
// SITE_PIN set      every page, file and websocket needs the number first.
// SITE_PIN not set  no pad; the site is as public as before.
//
// The number is a setting, never written here: this repository is public.
//
// The Stoat model is not in this repository either. The server finds it at
// STOAT_MODEL_PATH, or downloads it at startup from STOAT_MODEL_URL (with
// STOAT_MODEL_TOKEN, for a private GitHub repo), and hands it out only when
// SITE_PIN is set (or STOAT_OPEN=1, for a test on your own computer).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const COOKIE = 'bm_gate';
const COOKIE_DAYS = 90;
// Wrong tries allowed: a short number is only as good as the limit on guessing.
const PER_IP = 5, PER_ALL = 40, WINDOW_MS = 60 * 60 * 1000;
// Fetched without cookies by the browser, and they give nothing away.
const OPEN = /^\/(favicon\.ico|manifest\.webmanifest|robots\.txt|icons\/[\w.\-]+)$/;

function createGate(env = process.env, now = Date.now) {
  const pin = String(env.SITE_PIN || '').trim();
  // Without a secret of its own the cookie is signed with a random one, so a
  // restart asks for the number again. A cookie worked out from the number
  // alone could be guessed without ever touching the limit.
  const secret = env.SITE_SECRET || crypto.randomBytes(32);
  const token = pin ? crypto.createHmac('sha256', secret).update('gate:' + pin).digest('hex') : '';
  let tries = new Map(), all = 0, windowStart = now();

  const same = (a, b) => {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };
  const passed = (req) => {
    if (!pin) return true;
    const m = new RegExp('(?:^|;\\s*)' + COOKIE + '=([0-9a-f]+)').exec(req.headers.cookie || '');
    return !!m && same(m[1], token);
  };
  // The last address in X-Forwarded-For is the one the host's proxy added; the
  // ones before it are whatever the caller chose to send.
  const ipOf = (req) => String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() ||
    req.socket.remoteAddress || '?';

  function attempt(req, given) {
    if (now() - windowStart > WINDOW_MS) { tries = new Map(); all = 0; windowStart = now(); }
    const ip = ipOf(req), n = tries.get(ip) || 0;
    if (n >= PER_IP || all >= PER_ALL) return 429;
    if (!same(given, pin)) { tries.set(ip, n + 1); all++; return 403; }
    tries.delete(ip);
    return 200;
  }

  function middleware(req, res, next) {
    if (!pin) return next();
    if (req.path === '/gate' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 200) req.destroy(); });
      req.on('end', () => {
        const code = attempt(req, new URLSearchParams(body).get('pin') || '');
        if (code === 200) {
          const https = req.headers['x-forwarded-proto'] === 'https';
          res.setHeader('Set-Cookie', COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' +
            COOKIE_DAYS * 86400 + (https ? '; Secure' : ''));
        }
        res.status(code).end();
      });
      return;
    }
    if (OPEN.test(req.path) || passed(req)) return next();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    if (req.method === 'GET' && String(req.headers.accept || '').includes('text/html')) {
      return res.status(401).type('html').send(PAD);
    }
    res.status(401).end();
  }

  return { on: !!pin, middleware, passed, attempt };
}

const PAD = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Enter the number</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    background:#0e0f11;color:#e8e6e1;font-family:system-ui,sans-serif;touch-action:manipulation}
  main{width:min(84vw,280px);text-align:center}
  h1{font-size:1rem;font-weight:500}
  #dots{height:2rem;font-size:1.6rem;letter-spacing:.5em}
  #msg{height:1.4rem;color:#e8aa40;font-size:.85rem}
  #pad{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
  button{aspect-ratio:1;font-size:1.6rem;border-radius:50%;border:1px solid #3a3d42;
    background:#1a1c20;color:inherit;cursor:pointer}
  button:active{background:#2c2f35}
</style></head><body><main>
<h1>Enter the number</h1>
<div id="dots"></div><div id="msg" role="status"></div>
<div id="pad"></div>
</main><script>
var LEN = 4, typed = '', busy = false;
var dots = document.getElementById('dots'), msg = document.getElementById('msg');
function show(){ dots.textContent = '\\u25CF'.repeat(typed.length); }
function press(k){
  if (busy) return;
  if (k === '\\u232B') typed = typed.slice(0, -1);
  else if (k === 'C') typed = '';
  else if (typed.length < LEN) { typed += k; msg.textContent = ''; }
  show();
  if (typed.length === LEN) send();
}
function send(){
  busy = true;
  fetch('/gate', { method: 'POST', body: new URLSearchParams({ pin: typed }) }).then(function(r){
    if (r.ok) { location.reload(); return; }
    msg.textContent = r.status === 429 ? 'Too many tries. Wait an hour.' : 'Not that one.';
    typed = ''; show(); busy = false;
  }).catch(function(){ msg.textContent = 'No connection.'; typed = ''; show(); busy = false; });
}
['1','2','3','4','5','6','7','8','9','C','0','\\u232B'].forEach(function(k){
  var b = document.createElement('button');
  b.type = 'button'; b.textContent = k; b.onclick = function(){ press(k); };
  document.getElementById('pad').appendChild(b);
});
addEventListener('keydown', function(e){
  if (/^[0-9]$/.test(e.key)) press(e.key);
  else if (e.key === 'Backspace') press('\\u232B');
});
</script></body></html>`;

// The private model: found on disk or fetched once at startup.
function createStoat(env, gateOn, dataDir, log = console) {
  // STOAT_EGG=1: no number pad; Stoat stays out of sight until this browser has
  // found it (the word in the Support panel's haiku box). It hides Stoat from
  // passers-by and is no lock: this code is public.
  const egg = env.STOAT_EGG === '1' && !gateOn;
  const allowed = gateOn || egg || env.STOAT_OPEN === '1';
  let file = null, version = null;
  const visible = (req) => !egg || /(?:^|;\s*)bm_stoat=1(?:;|$)/.test(req.headers.cookie || '');

  const use = (p) => {
    const hash = crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex').slice(0, 10);
    file = p; version = 'stoat-' + hash;
    log.log('[stoat] model ready: ' + version + ' (' + (fs.statSync(p).size / 1048576).toFixed(1) + ' MB)');
  };

  async function load() {
    const local = env.STOAT_MODEL_PATH, url = env.STOAT_MODEL_URL;
    if (!local && !url) return;
    if (!allowed) { log.warn('[stoat] a model is set but SITE_PIN is not, so it is not served'); return; }
    try {
      if (local) { use(local); return; }
      // A token means a private GitHub file: ask for the bytes, not the JSON.
      const headers = env.STOAT_MODEL_TOKEN
        ? { Authorization: 'Bearer ' + env.STOAT_MODEL_TOKEN, Accept: 'application/vnd.github.raw+json',
            'User-Agent': 'Blundermind' }
        : {};
      const res = await fetch(url, { headers });
      if (!res.ok) throw new Error('download answered ' + res.status);
      const bytes = Buffer.from(await res.arrayBuffer());
      fs.mkdirSync(dataDir, { recursive: true });
      const p = path.join(dataDir, 'stoat.onnx');
      fs.writeFileSync(p, bytes);
      use(p);
    } catch (e) {
      log.warn('[stoat] no model: ' + e.message);
    }
  }

  function routes(app) {
    app.get('/api/stoat', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      if (file && visible(req)) res.json({ available: true, version });
      else res.json(file && egg ? { available: false, egg: true } : { available: false });
    });
    app.post('/api/stoat/found', (req, res) => {
      if (!file || !egg) { res.status(404).end(); return; }
      const https = req.headers['x-forwarded-proto'] === 'https';
      res.setHeader('Set-Cookie', 'bm_stoat=1; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + 365 * 86400 +
        (https ? '; Secure' : ''));
      res.status(204).end();
    });
    app.get('/models/stoat.onnx', (req, res) => {
      if (!file || !visible(req)) { res.status(404).end(); return; }
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'private, max-age=2592000');
      res.sendFile(path.resolve(file), { dotfiles: 'allow' });
    });
  }

  return { load, routes, ready: (req) => !!file && visible(req) };
}

module.exports = { createGate, createStoat };
