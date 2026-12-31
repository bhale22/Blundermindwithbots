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
  s.routes({ get: (p, f) => { routes[p] = f; } });
  let body;
  routes['/api/stoat']({}, { setHeader() {}, json: (j) => { body = j; } });
  assert.deepStrictEqual(body, { available: false });
  assert.strictEqual(warned.length, 1);
});
