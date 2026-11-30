'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers');
const config = require('../server/config');
const { start, server } = require('../server/index');

let base;
test.before(async () => {
  const s = await start(0);
  base = `http://127.0.0.1:${s.address().port}`;
});
test.after(() => server.close());

const post = (path, body, headers = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('Keys never reach the browser', async () => {
  config.anthropicKey = 'fake-anthropic-SECRET-VALUE';
  config.sarvamKey = 'sarvam-SECRET-VALUE';
  const text = await (await fetch(`${base}/api/config`)).text();
  config.anthropicKey = '';
  config.sarvamKey = '';
  assert.doesNotMatch(text, /SECRET/);
  const cfg = JSON.parse(text);
  assert.equal(cfg.languages.length, 5);
  assert.ok(cfg.limits && typeof cfg.limits.callsLeft === 'number');
});

test('Pages carry security headers', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('permissions-policy'), /microphone=\(self\)/);
});

test('Nothing outside the public folder is served', async () => {
  for (const path of ['/%2e%2e/package.json', '/%2e%2e%2fserver%2fconfig.js', '/..%2f.env']) {
    const res = await fetch(base + path);
    assert.ok([403, 404].includes(res.status), `${path} -> ${res.status}`);
  }
});

test('A call over HTTP, and the desk only shows its own calls', async () => {
  const startRes = await (await post('/api/call/start', { lang: 'en', deskId: 'http-desk' })).json();
  const reply = await (await post('/api/call/turn', { callId: startRes.callId, text: 'AC not cooling in my Swift' })).json();
  assert.equal(reply.agent.step, 'area');
  const mine = await (await fetch(`${base}/api/desk`, { headers: { 'x-desk-id': 'http-desk' } })).json();
  assert.equal(mine.calls.length, 1);
  const theirs = await (await fetch(`${base}/api/desk`, { headers: { 'x-desk-id': 'other' } })).json();
  assert.equal(theirs.calls.length, 0);
  const gone = await post('/api/call/turn', { callId: 'nope', text: 'hi' });
  assert.equal(gone.status, 404);
});

test('Audio routes are closed when Sarvam is off, and bad input is rejected', async () => {
  const startRes = await (await post('/api/call/start', { lang: 'en' })).json();
  const stt = await fetch(`${base}/api/call/stt?callId=${startRes.callId}`, { method: 'POST', body: Buffer.alloc(5000) });
  assert.equal(stt.status, 409);
  const speech = await fetch(`${base}/api/call/speech?callId=${startRes.callId}&n=1`);
  assert.equal(speech.status, 404);
  const bad = await fetch(`${base}/api/call/turn`, { method: 'POST', body: '{not json' });
  assert.equal(bad.status, 400);
  const big = await post('/api/call/turn', { callId: startRes.callId, text: 'x'.repeat(20000) });
  assert.equal(big.status, 413);
});

test('The desk can take a handed-over call over HTTP', async () => {
  const s = await (await post('/api/call/start', { lang: 'en', deskId: 'take-desk' })).json();
  await post('/api/call/turn', { callId: s.callId, text: 'my car is on fire' });
  const wrong = await post('/api/desk/take', { callId: s.callId }, { 'x-desk-id': 'nope' });
  assert.equal(wrong.status, 404);
  const ok = await (await post('/api/desk/take', { callId: s.callId }, { 'x-desk-id': 'take-desk' })).json();
  assert.ok(ok.agent.agentJoinedAt);
});

test('Too many new calls from one visitor are slowed down', async () => {
  let limited = false;
  for (let i = 0; i < 20 && !limited; i++) {
    const res = await post('/api/call/start', { lang: 'en' });
    limited = res.status === 429;
  }
  assert.ok(limited);
});
