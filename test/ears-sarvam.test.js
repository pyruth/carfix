'use strict';

// The Sarvam ears (server/voice/ears-sarvam.js) against a fake Sarvam realtime
// speech-to-text server on a local port. No real Sarvam service is called.

process.env.SARVAM_API_KEY = '';
process.env.ANTHROPIC_API_KEY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocketServer } = require('ws');
const { createEars, buildUrl, fromLocale, toLocale } = require('../server/voice/ears-sarvam');

const KEY = 'test-sarvam-key';

/** Poll until fn() is truthy. */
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

function quietLog() {
  const lines = [];
  const keep = (level) => (...args) => lines.push(`${level} ${args.join(' ')}`);
  return { info: keep('info'), warn: keep('warn'), error: keep('error'), lines };
}

/**
 * A fake Sarvam realtime STT server. `onConnection(conn, n)` runs for the n-th
 * socket (default: send session.begin); `refuse(n, req)` may return an HTTP status
 * to turn the n-th handshake away.
 */
async function fakeSarvam({ onConnection, onMessage, refuse } = {}) {
  const server = http.createServer((req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true });
  const conns = [];
  let attempts = 0;
  server.on('upgrade', (req, socket, head) => {
    attempts += 1;
    const status = refuse ? refuse(attempts, req) : null;
    if (status) {
      socket.write(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const conn = { ws, url: new URL(req.url, 'http://x'), headers: req.headers, messages: [], closed: null };
      conn.send = (msg) => ws.readyState === 1 && ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
      conn.audio = () => Buffer.concat(conn.messages.filter((m) => m.event === 'audio_input').map((m) => Buffer.from(m.audio, 'base64')));
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data));
        conn.messages.push(msg);
        if (onMessage) onMessage(conn, msg, conns.indexOf(conn) + 1);
      });
      ws.on('close', (code) => {
        conn.closed = code;
      });
      conns.push(conn);
      if (onConnection) onConnection(conn, conns.length);
      else conn.send({ event: 'session.begin', request_id: `req-${conns.length}`, config: {} });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `ws://127.0.0.1:${server.address().port}/speech-to-text-realtime/ws`,
    conns,
    get attempts() {
      return attempts;
    },
    async close() {
      for (const c of wss.clients) c.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Ears with recording callbacks. */
function ears(sarvam, extra = {}) {
  const got = { partials: [], finals: [], events: [], errors: [] };
  const log = extra.log || quietLog();
  const e = createEars({
    key: KEY,
    url: sarvam.url,
    lang: 'ta',
    log,
    logTurns: false,
    flushAfterMs: 40,
    reconnectDelayMs: 20,
    onPartial: (x) => {
      got.partials.push(x);
      got.events.push(`partial:${x.text}`);
    },
    onFinal: (x) => {
      got.finals.push(x);
      got.events.push(`final:${x.text}`);
    },
    onSpeechStart: () => got.events.push('speech_start'),
    onSpeechEnd: () => got.events.push('speech_end'),
    onError: (err) => {
      got.errors.push(err);
      got.events.push(`error:${err.code}:${err.fatal ? 'fatal' : 'passing'}`);
    },
    ...extra,
  });
  return { e, got, log };
}

/** n samples of 16 kHz PCM16, every sample = value. */
const pcm = (ms, value = 1) => {
  const b = Buffer.alloc(ms * 32);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE(value, i);
  return b;
};

test('No Sarvam key: createEars returns null', () => {
  assert.equal(createEars({ lang: 'en', onFinal() {} }), null);
  assert.equal(createEars({ key: '', lang: 'en' }), null);
});

test('Language codes map like speech.js: en -> en-IN and back; others are not ours', () => {
  assert.equal(toLocale('kn'), 'kn-IN');
  assert.equal(toLocale('xx'), 'en-IN');
  assert.equal(fromLocale('hi-IN'), 'hi');
  assert.equal(fromLocale('TE-IN'), 'te');
  assert.equal(fromLocale('ml-IN'), null);
  assert.equal(fromLocale(undefined), null);
});

test('The handshake: realtime path, key header, saaras:v4, 16 kHz linear16, auto language, lower silence, keyterms', async (t) => {
  const sarvam = await fakeSarvam();
  t.after(() => sarvam.close());
  const { e } = ears(sarvam);
  const conn = await waitFor(() => sarvam.conns[0], 2000, 'a connection');
  e.close();

  assert.equal(conn.url.pathname, '/speech-to-text-realtime/ws');
  assert.equal(conn.headers['api-subscription-key'], KEY);
  const q = Object.fromEntries(conn.url.searchParams);
  assert.equal(q.language_code, 'auto');
  assert.equal(q.model, 'saaras:v4');
  assert.equal(q.mode, 'transcribe');
  assert.equal(q.stream_type, 'balanced');
  assert.equal(q.encoding, 'linear16');
  assert.equal(q.sample_rate, '16000');
  assert.equal(q.silence_duration_ms, '500');
  const terms = JSON.parse(q.keyterms);
  assert.ok(Array.isArray(terms) && terms.length > 0 && terms.length <= 50);
  assert.ok(terms.every((x) => typeof x === 'string' && x.length <= 64));

  // The caller's own language instead of detection, a different silence, no keyterms.
  const pinned = new URL(buildUrl({ url: sarvam.url, detectLanguage: false, silenceMs: 350, keyterms: [] }, 'kn'));
  assert.equal(pinned.searchParams.get('language_code'), 'kn-IN');
  assert.equal(pinned.searchParams.get('silence_duration_ms'), '350');
  assert.equal(pinned.searchParams.has('keyterms'), false);

  // By default it talks to Sarvam itself.
  const real = new URL(buildUrl({}, 'en'));
  assert.equal(real.protocol, 'wss:');
  assert.equal(real.pathname, '/speech-to-text-realtime/ws');
});

test('Frames are batched to 100 ms messages in order; early frames wait for the socket; the rest is flushed', async (t) => {
  const sarvam = await fakeSarvam();
  t.after(() => sarvam.close());
  const { e, got } = ears(sarvam);
  const sent = [];
  // Seven 20 ms frames, pushed before the socket is even open.
  for (let i = 1; i <= 7; i++) {
    const f = pcm(20, i);
    sent.push(f);
    e.push(f);
  }
  const conn = await waitFor(() => sarvam.conns[0], 2000, 'a connection');
  await waitFor(() => conn.audio().length === 7 * 640, 2000, 'all audio');
  const sizes = conn.messages.filter((m) => m.event === 'audio_input').map((m) => Buffer.from(m.audio, 'base64').length);
  assert.deepEqual(sizes, [3200, 1280], 'one full 100 ms batch, then the remainder after a pause');
  assert.ok(conn.audio().equals(Buffer.concat(sent)), 'the audio arrives unchanged and in order');

  // 60 ms frames: messages are exactly 100 ms; odd byte counts and junk are dropped safely.
  conn.messages.length = 0;
  for (let i = 0; i < 5; i++) e.push(pcm(60, 9));
  e.push(Buffer.alloc(3)); // odd length: one whole sample is kept
  e.push(new Int16Array([5, 5]));
  e.push(null);
  e.push('not audio');
  await waitFor(() => conn.audio().length === 5 * 1920 + 2 + 4, 2000, 'second batch');
  const sizes2 = conn.messages.filter((m) => m.event === 'audio_input').map((m) => Buffer.from(m.audio, 'base64').length);
  assert.deepEqual(sizes2.slice(0, 3), [3200, 3200, 3200]);
  assert.equal(got.errors.length, 0);
  e.close();
});

test('Partials, finals and speech events map to the callbacks, with the language Sarvam heard', async (t) => {
  const sarvam = await fakeSarvam({
    onMessage(conn, msg) {
      if (msg.event !== 'audio_input' || conn.sentScript) return;
      conn.sentScript = true;
      conn.send({ event: 'vad.speech_start', utterance_idx: 0, confidence: '0.9' });
      conn.send({ event: 'transcript.partial', utterance_idx: 0, text: '  brake   noise ', language: 'hi-IN' });
      conn.send({ event: 'transcript.partial', utterance_idx: 0, text: '   ' }); // nothing to show
      conn.send({ event: 'vad.speech_end', utterance_idx: 0, confidence: '0.8' });
      conn.send({ event: 'transcript.final', utterance_idx: 0, text: 'brake noise and AC', language: 'en-IN', language_confidence: '0.91' });
      conn.send({ event: 'transcript.final', utterance_idx: 1, text: 'something', language: 'ml-IN' }); // not one of ours
      conn.send({ event: 'transcript.final', utterance_idx: 2, text: 'no language given' });
      conn.send({ event: 'transcript.final', utterance_idx: 3, text: '' }); // empty: still passed on
      conn.send({ event: 'session.end', request_id: 'r', audio_duration_s: '1.2' });
      conn.send({ event: 'something.new', x: 1 });
      conn.send('not json');
      conn.send({ event: 'pong' });
    },
  });
  t.after(() => sarvam.close());
  const { e, got } = ears(sarvam);
  e.push(pcm(100));
  await waitFor(() => got.finals.length === 4, 2000, 'four finals');
  e.close();

  assert.deepEqual(got.partials, [{ text: 'brake noise', lang: 'hi' }]);
  assert.deepEqual(got.finals, [
    { text: 'brake noise and AC', lang: 'en' },
    { text: 'something', lang: 'ta' },
    { text: 'no language given', lang: 'ta' },
    { text: '', lang: 'ta' },
  ]);
  assert.deepEqual(got.events.slice(0, 4), ['speech_start', 'partial:brake noise', 'speech_end', 'final:brake noise and AC']);
  assert.equal(got.errors.length, 0);
});

test('Keep-alive: a ping goes out while no audio does', async (t) => {
  const sarvam = await fakeSarvam({
    onMessage(conn, msg) {
      if (msg.event === 'ping') conn.send({ event: 'pong' });
    },
  });
  t.after(() => sarvam.close());
  const { e, got } = ears(sarvam, { keepAliveMs: 60 });
  const conn = await waitFor(() => sarvam.conns[0], 2000, 'a connection');
  await waitFor(() => conn.messages.some((m) => m.event === 'ping'), 2000, 'a ping');
  assert.deepEqual(
    conn.messages.find((m) => m.event === 'ping'),
    { event: 'ping' },
  );
  assert.equal(got.errors.length, 0);
  e.close();
});

test('An unexpected close is reconnected once with nothing replayed; the second is fatal', async (t) => {
  const sarvam = await fakeSarvam({
    onMessage(conn, msg, n) {
      if (msg.event !== 'audio_input' || conn.dropped) return;
      conn.dropped = true;
      if (n === 1) conn.send({ event: 'vad.speech_start', utterance_idx: 0 }); // caller mid-sentence
      setTimeout(() => conn.ws.close(1011, 'internal'), 10);
    },
  });
  t.after(() => sarvam.close());
  const { e, got } = ears(sarvam, { reconnectDelayMs: 150, flushAfterMs: 200 });

  // 100 ms goes to the first socket; 40 ms waits in a half-filled batch when it fails.
  e.push(pcm(140, 1));
  await waitFor(() => got.errors.length === 1, 2000, 'the first failure');
  assert.equal(got.errors[0].code, 'reconnecting');
  assert.equal(got.errors[0].fatal, false);
  assert.deepEqual(got.events.slice(0, 2), ['speech_start', 'speech_end'], 'a voice cut off by the drop is ended');
  e.push(pcm(20, 7)); // arrives while reconnecting: kept for the new socket

  const second = await waitFor(() => sarvam.conns[1], 2000, 'the reconnection');
  e.push(pcm(80, 2));
  await waitFor(() => second.audio().length === 3200, 2000, 'new audio on the new socket');
  assert.ok(second.audio().equals(Buffer.concat([pcm(20, 7), pcm(80, 2)])), 'only new audio: nothing sent before the drop is replayed');

  await waitFor(() => got.errors.length === 2, 2000, 'the second failure');
  assert.equal(got.errors[1].fatal, true);
  assert.equal(got.errors[1].closeCode, 1011);
  await sleep(100);
  assert.equal(sarvam.conns.length, 2, 'no third connection');
  e.push(pcm(100, 3)); // ignored, never throws
  e.close();
  e.close();
  assert.equal(got.errors.length, 2, 'the fatal error is reported once');
});

test('A rejected key is fatal at once, without a doomed reconnect', async (t) => {
  const sarvam = await fakeSarvam({
    onConnection(conn) {
      conn.send({ event: 'error', code: 'invalid_subscription_key', message: 'Invalid API key', is_fatal: true, status_code: 401 });
      conn.ws.close(1003, 'invalid key');
    },
  });
  t.after(() => sarvam.close());
  const { e, got } = ears(sarvam);
  await waitFor(() => got.errors.length === 1, 2000, 'the error');
  await sleep(80);
  assert.equal(got.errors[0].fatal, true);
  assert.equal(got.errors[0].code, 'invalid_subscription_key');
  assert.equal(got.errors[0].status, 401);
  assert.equal(got.errors[0].creditUsedUp, false, 'a bad key is not used-up credit');
  assert.equal(sarvam.conns.length, 1);
  e.close();
});

test('Credit used up: the fatal error says creditUsedUp, at once and without a reconnect', async (t) => {
  // The three ways it can arrive: Sarvam's error event (the code speech.js knows, here
  // with a 429 status as the REST API sends it), the code as the close reason, or HTTP 402.
  const cases = [
    {
      name: 'error event',
      onConnection(conn) {
        conn.send({ event: 'error', code: 'insufficient_quota_error', message: 'Quota exhausted', is_fatal: true, status_code: 429 });
        conn.ws.close(1003, 'quota');
      },
    },
    {
      name: 'mid-call, flagged non-fatal',
      onMessage(conn, msg) {
        if (msg.event === 'audio_input' && !conn.told) {
          conn.told = true;
          conn.send({ event: 'error', code: 'insufficient_quota_error', message: 'Quota exhausted', is_fatal: false });
        }
      },
    },
    {
      name: 'close reason',
      onConnection(conn) {
        conn.ws.close(1003, 'insufficient_quota_error');
      },
    },
    { name: 'HTTP 402', refuse: () => 402 },
  ];
  for (const c of cases) {
    const sarvam = await fakeSarvam(c);
    t.after(() => sarvam.close());
    const { e, got } = ears(sarvam);
    e.push(pcm(100));
    await waitFor(() => got.errors.length === 1, 2000, `${c.name}: the error`);
    await sleep(80);
    assert.equal(got.errors.length, 1, `${c.name}: one error only`);
    assert.equal(got.errors[0].fatal, true, c.name);
    assert.equal(got.errors[0].creditUsedUp, true, c.name);
    assert.equal(sarvam.attempts, 1, `${c.name}: no reconnect`);
    e.push(pcm(100)); // ignored
    e.close();
  }
});

test('A rate limit (1003 without the quota code) is not used-up credit: one reconnect, then fatal', async (t) => {
  const sarvam = await fakeSarvam({
    onConnection(conn) {
      conn.ws.close(1003, 'rate limit exceeded');
    },
  });
  t.after(() => sarvam.close());
  const { got } = ears(sarvam);
  await waitFor(() => got.errors.length === 2, 2000, 'two errors');
  assert.deepEqual(got.errors.map((x) => [x.code, x.fatal, x.creditUsedUp]), [
    ['reconnecting', false, undefined],
    ['closed', true, false],
  ]);
  assert.equal(got.errors[1].closeCode, 1003);
  assert.equal(sarvam.attempts, 2);
});

test('A handshake refused with HTTP 403 is fatal at once', async (t) => {
  const sarvam = await fakeSarvam({ refuse: () => 403 });
  t.after(() => sarvam.close());
  const { got } = ears(sarvam);
  await waitFor(() => got.errors.length === 1, 2000, 'the error');
  await sleep(80);
  assert.equal(got.errors[0].fatal, true);
  assert.equal(got.errors[0].status, 403);
  assert.equal(sarvam.attempts, 1);
});

test('A network failure on connect uses the one retry, then is fatal', async (t) => {
  const sarvam = await fakeSarvam({ refuse: () => 503 });
  t.after(() => sarvam.close());
  const { got } = ears(sarvam);
  await waitFor(() => got.errors.length === 2, 2000, 'two errors');
  assert.deepEqual(got.errors.map((e) => [e.code, e.fatal]), [
    ['reconnecting', false],
    ['handshake_refused', true],
  ]);
  assert.equal(sarvam.attempts, 2);
});

test('Refused keyterms: it connects again without them, with no error for the caller', async (t) => {
  const sarvam = await fakeSarvam({
    onConnection(conn) {
      if (conn.url.searchParams.has('keyterms')) {
        conn.send({ event: 'error', code: 'invalid_request', message: 'bad keyterms', is_fatal: true, status_code: 400 });
        conn.ws.close(4000, 'invalid_request');
        return;
      }
      conn.send({ event: 'session.begin', request_id: 'r2', config: {} });
    },
  });
  t.after(() => sarvam.close());
  const { e, got } = ears(sarvam);
  const second = await waitFor(() => sarvam.conns[1], 2000, 'a second connection');
  assert.equal(second.url.searchParams.has('keyterms'), false);
  e.push(pcm(100, 4));
  await waitFor(() => second.audio().length === 3200, 2000, 'audio');
  assert.equal(got.errors.length, 0);
  e.close();
});

test('A non-fatal Sarvam error is passed on and the socket stays up', async (t) => {
  const sarvam = await fakeSarvam({
    onMessage(conn, msg) {
      if (msg.event === 'audio_input' && !conn.warned) {
        conn.warned = true;
        conn.send({ event: 'error', code: 'chunk_too_large', message: 'too big', is_fatal: false });
      }
    },
  });
  t.after(() => sarvam.close());
  const { e, got } = ears(sarvam);
  e.push(pcm(100, 1));
  await waitFor(() => got.errors.length === 1, 2000, 'the error');
  assert.equal(got.errors[0].code, 'chunk_too_large');
  assert.ok(!got.errors[0].fatal);
  e.push(pcm(100, 2));
  await waitFor(() => sarvam.conns[0].audio().length === 6400, 2000, 'more audio');
  assert.equal(sarvam.conns.length, 1);
  e.close();
});

test('close() ends the Sarvam session; nothing is called back afterwards and nothing reconnects', async (t) => {
  const sarvam = await fakeSarvam({
    onMessage(conn, msg) {
      // Sarvam answering late, after the end: must not reach the caller.
      if (msg.event === 'end') conn.send({ event: 'transcript.final', utterance_idx: 0, text: 'too late' });
    },
  });
  t.after(() => sarvam.close());
  const { e, got } = ears(sarvam);
  const conn = await waitFor(() => sarvam.conns[0], 2000, 'a connection');
  await sleep(30);
  e.close();
  await waitFor(() => conn.closed !== null, 2000, 'the close');
  assert.deepEqual(conn.messages.at(-1), { event: 'end' });
  assert.equal(conn.closed, 1000);
  await sleep(80);
  assert.equal(sarvam.conns.length, 1);
  assert.equal(got.finals.length, 0);
  assert.equal(got.errors.length, 0);
  e.push(pcm(20)); // no throw
  e.close();
});

test('Closing while still connecting is quiet', async (t) => {
  const sarvam = await fakeSarvam();
  t.after(() => sarvam.close());
  const { e, got } = ears(sarvam);
  e.close();
  await sleep(80);
  assert.equal(got.errors.length, 0);
});

test('A callback that throws does not stop the ears', async (t) => {
  const sarvam = await fakeSarvam({
    onMessage(conn, msg) {
      if (msg.event !== 'audio_input' || conn.done) return;
      conn.done = true;
      conn.send({ event: 'transcript.partial', utterance_idx: 0, text: 'one' });
      conn.send({ event: 'transcript.final', utterance_idx: 0, text: 'one two' });
    },
  });
  t.after(() => sarvam.close());
  const finals = [];
  const log = quietLog();
  const e = createEars({
    key: KEY,
    url: sarvam.url,
    lang: 'en',
    log,
    onPartial() {
      throw new Error('page bug');
    },
    onFinal: (x) => finals.push(x.text),
  });
  e.push(pcm(100));
  await waitFor(() => finals.length === 1, 2000, 'the final');
  assert.deepEqual(finals, ['one two']);
  assert.ok(log.lines.some((l) => l.includes('onPartial callback failed')));
  e.close();
});

test("The caller's words are logged only when logTurns is on", async (t) => {
  const words = 'my clutch is slipping badly';
  const script = (conn, msg) => {
    if (msg.event !== 'audio_input' || conn.done) return;
    conn.done = true;
    conn.send({ event: 'transcript.partial', utterance_idx: 0, text: words });
    conn.send({ event: 'transcript.final', utterance_idx: 0, text: words, language: 'en-IN' });
    conn.send({ event: 'error', code: 'chunk_too_large', message: 'x', is_fatal: false });
  };
  const sarvam = await fakeSarvam({ onMessage: script });
  t.after(() => sarvam.close());

  const off = ears(sarvam, { logTurns: false });
  off.e.push(pcm(100));
  await waitFor(() => off.got.finals.length === 1 && off.got.errors.length === 1, 2000, 'the final');
  off.e.close();
  assert.ok(off.log.lines.length > 0, 'something was logged');
  assert.ok(!off.log.lines.some((l) => l.includes('clutch')), 'no words in the log');

  const on = ears(sarvam, { logTurns: true });
  on.e.push(pcm(100));
  await waitFor(() => on.got.finals.length === 1, 2000, 'the final');
  on.e.close();
  assert.ok(on.log.lines.some((l) => l.includes(words)));
});
