'use strict';

// ears-chain.js: providers tried in order, with fake providers (and one fake Gemini
// server for the Google -> next fallback). No network.

process.env.GEMINI_API_KEY = '';
process.env.SARVAM_API_KEY = '';
process.env.ANTHROPIC_API_KEY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocketServer } = require('ws');
const { createEarsChain, earsFromConfig, sttOrder } = require('../server/voice/ears-chain');
const google = require('../server/voice/ears-google');

const quietLog = () => ({ info() {}, warn() {}, error() {} });
async function waitFor(fn, ms = 2000, what = 'condition') {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A fake provider that records what it gets and lets the test drive its callbacks. */
function fakeProvider(name, { ready = true, returnNull = false, marksSarvamCredit = false, readyTimeoutMs } = {}) {
  const p = { name, instances: [], marksSarvamCredit, readyTimeoutMs };
  p.create = (opts) => {
    if (returnNull) return null;
    const inst = { opts, pushed: [], closed: false };
    inst.audio = () => Buffer.concat(inst.pushed);
    p.instances.push(inst);
    if (ready) setImmediate(() => opts.onReady && opts.onReady());
    return {
      push: (buf) => inst.pushed.push(Buffer.from(buf)),
      close: () => (inst.closed = true),
    };
  };
  return p;
}

function chainEars(providers, extra = {}) {
  const ev = { partials: [], finals: [], starts: 0, ends: 0, errors: [], providers: [] };
  const createEars = createEarsChain(providers, { log: quietLog(), onProvider: (name, info) => ev.providers.push({ name, ...info }) });
  const ears = createEars({
    lang: 'ta',
    onPartial: (x) => ev.partials.push(x),
    onFinal: (x) => ev.finals.push(x),
    onSpeechStart: () => (ev.starts += 1),
    onSpeechEnd: () => (ev.ends += 1),
    onError: (e) => ev.errors.push(e),
    ...extra,
  });
  return { ears, ev };
}

const fatal = (msg, extra = {}) => Object.assign(new Error(msg), { fatal: true, ...extra });
const frame = (n) => Buffer.alloc(3200, n); // 100 ms

test('CARFIX_STT parses to a provider list', () => {
  assert.deepEqual(sttOrder('google,sarvam'), ['google', 'sarvam']);
  assert.deepEqual(sttOrder(' Sarvam '), ['sarvam']);
  assert.deepEqual(sttOrder('google, google, other'), ['google']);
});

test('earsFromConfig: no Gemini key, or sarvam only, keeps the session default (undefined)', () => {
  const env = { CARFIX_STT: 'x' };
  assert.equal(earsFromConfig({ cfg: { stt: 'google,sarvam', geminiKey: '' }, env, log: quietLog() }), undefined);
  assert.equal(earsFromConfig({ cfg: { stt: 'sarvam', geminiKey: 'k' }, env, log: quietLog() }), undefined);
  assert.equal(typeof earsFromConfig({ cfg: { stt: 'google,sarvam', geminiKey: 'k', sarvamEnabled: true }, env, log: quietLog() }), 'function');
  // Under node --test with no CARFIX_STT set, Google is never used.
  assert.equal(earsFromConfig({ cfg: { stt: 'google,sarvam', geminiKey: 'k' }, env: { NODE_TEST_CONTEXT: 'child' }, log: quietLog() }), undefined);
});

test('The first provider is used; callbacks and audio pass through; onProvider names it', async (t) => {
  const a = fakeProvider('google');
  const b = fakeProvider('sarvam');
  const { ears, ev } = chainEars([a, b]);
  t.after(() => ears.close());
  assert.equal(ears.provider, 'google');
  assert.deepEqual(ev.providers, [{ name: 'google', from: null, reason: 'start' }]);
  ears.push(frame(1));
  const inst = a.instances[0];
  assert.equal(inst.opts.lang, 'ta');
  inst.opts.onSpeechStart();
  inst.opts.onPartial({ text: 'என்', lang: 'ta' });
  inst.opts.onFinal({ text: 'என் கார்', lang: 'ta' });
  inst.opts.onSpeechEnd();
  inst.opts.onError(Object.assign(new Error('blip'), { fatal: false, code: 'reconnecting' }));
  assert.equal(inst.audio().length, 3200);
  assert.deepEqual(ev.finals, [{ text: 'என் கார்', lang: 'ta' }]);
  assert.equal(ev.partials.length, 1);
  assert.equal(ev.starts, 1);
  assert.equal(ev.ends, 1);
  assert.equal(ev.errors.length, 1);
  assert.equal(ev.errors[0].fatal, false);
  assert.equal(b.instances.length, 0);
});

test('A fatal error moves the call to the next provider, replaying the last second of audio; the session hears no error', async (t) => {
  const a = fakeProvider('google');
  const b = fakeProvider('sarvam', { marksSarvamCredit: true });
  const { ears, ev } = chainEars([a, b]);
  t.after(() => ears.close());
  for (let i = 1; i <= 15; i += 1) ears.push(frame(i)); // 1.5 s
  a.instances[0].opts.onSpeechStart();
  a.instances[0].opts.onError(fatal('quota', { creditUsedUp: true, code: 'quota' }));
  assert.equal(a.instances[0].closed, true);
  assert.equal(ears.provider, 'sarvam');
  assert.equal(ev.errors.length, 0);
  assert.equal(ev.ends, 1); // the speech the old provider was hearing is ended for it
  assert.deepEqual(ev.providers.map((p) => p.name), ['google', 'sarvam']);
  assert.equal(ev.providers[1].from, 'google');
  const replay = b.instances[0].audio();
  assert.equal(replay.length, 32000); // the last 1 s
  assert.equal(replay[0], 6); // frames 6..15
  assert.equal(replay[replay.length - 1], 15);
  ears.push(frame(16));
  assert.equal(b.instances[0].audio().length, 35200);
  // The old provider is not heard any more.
  a.instances[0].opts.onFinal({ text: 'stale', lang: 'ta' });
  b.instances[0].opts.onFinal({ text: 'fresh', lang: 'ta' });
  assert.deepEqual(ev.finals.map((f) => f.text), ['fresh']);
});

test('A provider that does not connect within its readyTimeoutMs is replaced', async (t) => {
  const a = fakeProvider('google', { ready: false, readyTimeoutMs: 40 });
  const b = fakeProvider('sarvam');
  const { ears, ev } = chainEars([a, b]);
  t.after(() => ears.close());
  ears.push(frame(3));
  await waitFor(() => ears.provider === 'sarvam', 1000, 'switch');
  assert.equal(a.instances[0].closed, true);
  assert.equal(ev.providers[1].reason, 'connect_timeout');
  assert.equal(b.instances[0].audio().length, 3200);
  assert.equal(ev.errors.length, 0);
});

test('A ready provider is not timed out', async (t) => {
  const a = fakeProvider('google', { readyTimeoutMs: 30 });
  const b = fakeProvider('sarvam');
  const { ears } = chainEars([a, b]);
  t.after(() => ears.close());
  await sleep(80);
  assert.equal(ears.provider, 'google');
  assert.equal(b.instances.length, 0);
});

test('A provider with no key (create returns null) is skipped', (t) => {
  const a = fakeProvider('google', { returnNull: true });
  const b = fakeProvider('sarvam');
  const { ears, ev } = chainEars([a, b]);
  t.after(() => ears.close());
  assert.equal(ears.provider, 'sarvam');
  assert.deepEqual(ev.providers.map((p) => p.name), ['sarvam']);
});

test('No provider can start: createEars returns null (the session listens in the browser)', () => {
  const { ears } = chainEars([fakeProvider('google', { returnNull: true }), fakeProvider('sarvam', { returnNull: true })]);
  assert.equal(ears, null);
});

test('Fatal is reported only when the last provider fails; Sarvam credit is marked only from Sarvam', () => {
  const a = fakeProvider('google');
  const b = fakeProvider('sarvam', { marksSarvamCredit: true });
  const { ears, ev } = chainEars([a, b]);
  a.instances[0].opts.onError(fatal('google gone', { code: 'refused' }));
  assert.equal(ev.errors.length, 0);
  b.instances[0].opts.onError(fatal('sarvam gone', { creditUsedUp: true, code: 'insufficient_quota_error' }));
  assert.equal(ev.errors.length, 1);
  assert.equal(ev.errors[0].fatal, true);
  assert.equal(ev.errors[0].creditUsedUp, true);
  assert.equal(ev.errors[0].provider, 'sarvam');
  ears.push(frame(1)); // after the end: ignored
  assert.equal(b.instances[0].audio().length, 0);

  // Google alone: its quota is not Sarvam's credit.
  const g = fakeProvider('google');
  const only = chainEars([g]);
  g.instances[0].opts.onError(fatal('quota', { creditUsedUp: true }));
  assert.equal(only.ev.errors.length, 1);
  assert.equal(only.ev.errors[0].fatal, true);
  assert.equal(only.ev.errors[0].creditUsedUp, false);
  assert.equal(only.ev.errors[0].providerCreditUsedUp, true);
});

test('close() closes the current provider and silences everything', () => {
  const a = fakeProvider('google');
  const { ears, ev } = chainEars([a, fakeProvider('sarvam')]);
  ears.close();
  assert.equal(a.instances[0].closed, true);
  a.instances[0].opts.onFinal({ text: 'late', lang: 'ta' });
  assert.equal(ev.finals.length, 0);
  ears.close();
});

test('Real Google ears on a fake server refusing with 403 fall back to the next provider with the audio replayed', async (t) => {
  const server = http.createServer((req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket) => {
    const body = 'billing account disabled';
    socket.write(`HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    socket.destroy();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => (wss.close(), server.close(() => r()))));
  const url = `ws://127.0.0.1:${server.address().port}/ws`;
  const g = { name: 'google', readyTimeoutMs: 3000, create: (opts) => google.createEars({ ...opts, key: 'k', url, log: quietLog() }) };
  const s = fakeProvider('sarvam', { marksSarvamCredit: true });
  const { ears, ev } = chainEars([g, s]);
  t.after(() => ears.close());
  ears.push(frame(4));
  ears.push(frame(5));
  await waitFor(() => ears.provider === 'sarvam', 2000, 'fallback');
  assert.equal(ev.errors.length, 0);
  assert.match(ev.providers[1].reason, /quota/); // Google's billing refusal
  assert.equal(s.instances[0].audio().length, 6400);
});
