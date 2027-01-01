// The number pad and the private model (gate.js).
const { test } = require('node:test');
const assert = require('node:assert');
const { createGate, createStoat } = require('../gate.js');

const req = (cookie, ip = '1.1.1.1') => ({ headers: { cookie, 'x-forwarded-for': '9.9.9.9, ' + ip }, socket: {} });

test('no SITE_PIN: the site is open', () => {
  const g = createGate({});
  assert.strictEqual(g.on, false);
  assert.strictEqual(g.passed(req()), true);
});

test('with a number, nothing passes without its cookie, and a made-up cookie fails', () => {
  const g = createGate({ SITE_PIN: '4242' });
  assert.strictEqual(g.passed(req()), false);
  assert.strictEqual(g.passed(req('bm_gate=abc123')), false);
});

test('five wrong tries shut one address out, even with the right number, for an hour', () => {
  let t = 0;
  const g = createGate({ SITE_PIN: '4242' }, () => t);
  for (let i = 0; i < 5; i++) assert.strictEqual(g.attempt(req(), '0000'), 403);
  assert.strictEqual(g.attempt(req(), '4242'), 429);
  assert.strictEqual(g.attempt(req('', '2.2.2.2'), '4242'), 200);
  t = 61 * 60 * 1000;
  assert.strictEqual(g.attempt(req(), '4242'), 200);
});

test('wrong tries from many addresses are limited too', () => {
  const g = createGate({ SITE_PIN: '4242' });
  for (let i = 0; i < 40; i++) g.attempt(req('', '10.0.0.' + i), '0000');
  assert.strictEqual(g.attempt(req('', '3.3.3.3'), '4242'), 429);
});

test('the model is not served from a site without the number', async () => {
  const warned = [];
  const s = createStoat({ STOAT_MODEL_PATH: __filename }, false, '.', { log() {}, warn: (m) => warned.push(m) });
  await s.load();
  const routes = {};
  s.routes({ get: (p, f) => { routes[p] = f; }, post() {} });
  let body;
  routes['/api/stoat']({}, { setHeader() {}, json: (j) => { body = j; } });
  assert.deepStrictEqual(body, { available: false });
  assert.strictEqual(warned.length, 1);
});

test('the egg: Stoat stays out of sight until this browser has found it', async () => {
  const s = createStoat({ STOAT_MODEL_PATH: __filename, STOAT_EGG: '1' }, false, '.', { log() {}, warn() {} });
  await s.load();
  const routes = {};
  s.routes({ get: (p, f) => { routes['GET ' + p] = f; }, post: (p, f) => { routes['POST ' + p] = f; } });
  const ask = (route, cookie) => {
    const got = { status: 200, headers: {} };
    const res = { setHeader: (k, v) => { got.headers[k] = v; }, json: (j) => { got.body = j; }, sendFile: () => { got.sent = true; },
      status: (c) => { got.status = c; return res; }, end() {} };
    routes[route]({ headers: { cookie } }, res);
    return got;
  };
  assert.deepStrictEqual(ask('GET /api/stoat').body, { available: false, egg: true });
  assert.strictEqual(ask('GET /models/stoat.onnx').status, 404);
  assert.strictEqual(s.ready({ headers: {} }), false);
  const found = ask('POST /api/stoat/found');
  assert.strictEqual(found.status, 204);
  assert.match(found.headers['Set-Cookie'], /^bm_stoat=1; /);
  assert.strictEqual(ask('GET /api/stoat', 'a=b; bm_stoat=1').body.available, true);
  assert.strictEqual(ask('GET /models/stoat.onnx', 'bm_stoat=1').sent, true);
  assert.strictEqual(s.ready({ headers: { cookie: 'bm_stoat=1' } }), true);
});
