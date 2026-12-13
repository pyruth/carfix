'use strict';

// The Google ears (server/voice/ears-google.js) against a fake Gemini Live server on a
// local port. No real Google service is called.

process.env.GEMINI_API_KEY = '';
process.env.SARVAM_API_KEY = '';
process.env.ANTHROPIC_API_KEY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocketServer } = require('ws');
const { createEars, stripCarryOver, classify, fromLanguageCode } = require('../server/voice/ears-google');

const KEY = 'test-google-key';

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
const quietLog = () => ({ info() {}, warn() {}, error() {} });

/**
 * A fake Gemini Live server. onSetup(conn, n) runs at the n-th socket's setup message
 * (default: setupComplete); refuse(n) may return an HTTP status for the n-th handshake.
 */
async function fakeGoogle({ onSetup, refuse } = {}) {
  const server = http.createServer((req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true });
  const conns = [];
  let attempts = 0;
  server.on('upgrade', (req, socket, head) => {
    attempts += 1;
    const status = refuse ? refuse(attempts) : null;
    if (status) {
      const body = status === 403 ? 'Permission denied: billing account disabled' : 'refused';
      socket.write(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const conn = { ws, headers: req.headers, messages: [] };
      // Like Google: JSON in binary frames.
      conn.send = (msg) => ws.readyState === 1 && ws.send(Buffer.from(JSON.stringify(msg)), { binary: true });
      conn.audio = () => Buffer.concat(conn.messages.filter((m) => m.realtimeInput && m.realtimeInput.audio).map((m) => Buffer.from(m.realtimeInput.audio.data, 'base64')));
      conn.activity = (type) => conn.send({ serverContent: {}, voiceActivity: { type, audioOffset: '0.2s' } });
      conn.interim = (text) => conn.send({ serverContent: { interimInputTranscription: { text } } });
      conn.final = (text, languageCode) => conn.send({ serverContent: { inputTranscription: { text, ...(languageCode ? { languageCode } : {}) } } });
      conns.push(conn);
      const n = conns.length;
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data));
        conn.messages.push(msg);
        if (msg.setup) {
          conn.setup = msg.setup;
          if (onSetup) onSetup(conn, n);
          else conn.send({ setupComplete: {} });
        }
      });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${server.address().port}/ws`;
  return {
    url,
    conns,
    attempts: () => attempts,
    close: () =>
      new Promise((r) => {
        for (const c of conns) c.ws.terminate();
        wss.close();
        server.close(() => r());
      }),
  };
}

function earsOn(fake, extra = {}) {
  const ev = { partials: [], finals: [], starts: 0, ends: 0, errors: [], ready: 0 };
  const ears = createEars({
    key: KEY,
    url: fake.url,
    lang: 'en',
    log: quietLog(),
    logTurns: false,
    keyterms: ['Koramangala', 'Swift'],
    reconnectDelayMs: 10,
    onPartial: (x) => ev.partials.push(x),
    onFinal: (x) => ev.finals.push(x),
    onSpeechStart: () => (ev.starts += 1),
    onSpeechEnd: () => (ev.ends += 1),
    onError: (e) => ev.errors.push(e),
    onReady: () => (ev.ready += 1),
    ...extra,
  });
  return { ears, ev };
}

test('No Gemini key: createEars returns null', () => {
  assert.equal(createEars({ key: '' }), null);
});

test('Language codes map to ours; others are not ours', () => {
  assert.equal(fromLanguageCode('ta'), 'ta');
  assert.equal(fromLanguageCode('hi-IN'), 'hi');
  assert.equal(fromLanguageCode('fr'), null);
  assert.equal(fromLanguageCode(undefined), null);
});

test('Setup: key header, model, TEXT, auto languages, vocabulary, silence; audio goes out in 100 ms base64 chunks', async (t) => {
  const fake = await fakeGoogle();
  t.after(() => fake.close());
  const { ears, ev } = earsOn(fake, { silenceMs: 450 });
  t.after(() => ears.close());
  ears.push(Buffer.alloc(1600, 1)); // before the socket is ready: kept
  await waitFor(() => ev.ready === 1, 2000, 'ready');
  const c = fake.conns[0];
  assert.equal(c.headers['x-goog-api-key'], KEY);
  assert.equal(c.setup.model, 'models/gemini-transcribe-live-1');
  assert.deepEqual(c.setup.generationConfig.responseModalities, ['TEXT']);
  assert.deepEqual(c.setup.inputAudioTranscription.languageCodes, []);
  assert.deepEqual(c.setup.inputAudioTranscription.customVocabulary, ['Koramangala', 'Swift']);
  assert.equal(c.setup.realtimeInputConfig.automaticActivityDetection.silenceDurationMs, 450);
  ears.push(Buffer.alloc(1600, 2));
  await waitFor(() => c.audio().length === 3200, 2000, 'first batch');
  const audioMsg = c.messages.find((m) => m.realtimeInput && m.realtimeInput.audio);
  assert.equal(audioMsg.realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
  ears.push(Buffer.alloc(640, 3)); // a half batch is flushed after a quiet moment
  await waitFor(() => c.audio().length === 3840, 2000, 'flush');
});

test('Activity, partials and finals map to the callbacks, with the language Google heard', async (t) => {
  const fake = await fakeGoogle();
  t.after(() => fake.close());
  const { ears, ev } = earsOn(fake, { lang: 'en' });
  t.after(() => ears.close());
  await waitFor(() => ev.ready, 2000, 'ready');
  const c = fake.conns[0];
  c.activity('ACTIVITY_START');
  c.interim('என் கார்');
  c.interim('என் கார்'); // Google repeats interims: passed on once
  c.interim('என் கார் ஸ்டார்ட் ஆகல');
  c.final('என் கார் ஸ்டார்ட் ஆகல.', 'ta');
  c.send({ serverContent: { generationComplete: true } });
  c.activity('ACTIVITY_END');
  await waitFor(() => ev.ends === 1, 2000, 'speech end');
  assert.equal(ev.starts, 1);
  assert.deepEqual(ev.partials.map((p) => p.text), ['என் கார்', 'என் கார் ஸ்டார்ட் ஆகல']);
  assert.deepEqual(ev.finals, [{ text: 'என் கார் ஸ்டார்ட் ஆகல.', lang: 'ta' }]);
  // A language we do not speak, or none: the caller's.
  c.activity('ACTIVITY_START');
  c.final('Bonjour', 'fr');
  c.activity('ACTIVITY_END');
  await waitFor(() => ev.finals.length === 2, 2000, 'second final');
  assert.deepEqual(ev.finals[1], { text: 'Bonjour', lang: 'en' });
});

test("A later utterance's partials lose the previous final's words that Google repeats", async (t) => {
  assert.equal(stripCarryOver(' when I stop the car. Can a', 'My brakes are squeaking when I stop the car.'), 'Can a');
  assert.equal(stripCarryOver(' when I stop the', 'My brakes are squeaking when I stop the car.'), '');
  assert.equal(stripCarryOver(' morning? Gaadi garam', 'Can a mechanic come to Koramangala tomorrow morning?'), 'Gaadi garam');
  assert.equal(stripCarryOver('Yes please', 'Can I book it?'), 'Yes please');
  const fake = await fakeGoogle();
  t.after(() => fake.close());
  const { ears, ev } = earsOn(fake);
  t.after(() => ears.close());
  await waitFor(() => ev.ready, 2000, 'ready');
  const c = fake.conns[0];
  c.activity('ACTIVITY_START');
  c.final('My brakes are squeaking when I stop the car.', 'en');
  c.activity('ACTIVITY_END');
  c.activity('ACTIVITY_START');
  c.interim(' when I stop the');
  c.interim(' when I stop the car. Can a mechanic');
  c.final(' Can a mechanic come?', 'en');
  c.activity('ACTIVITY_END');
  await waitFor(() => ev.finals.length === 2, 2000, 'finals');
  assert.deepEqual(ev.partials.map((p) => p.text), ['Can a mechanic']);
  assert.equal(ev.finals[1].text, 'Can a mechanic come?');
});

test('An utterance Google never finalises: its last interim is handed on as the final', async (t) => {
  const fake = await fakeGoogle();
  t.after(() => fake.close());
  const { ears, ev } = earsOn(fake, { finalGraceMs: 60 });
  t.after(() => ears.close());
  await waitFor(() => ev.ready, 2000, 'ready');
  const c = fake.conns[0];
  c.activity('ACTIVITY_START');
  c.interim('I have a Maruti Swift');
  c.activity('ACTIVITY_END');
  await waitFor(() => ev.finals.length === 1, 2000, 'promoted final');
  assert.deepEqual(ev.finals[0], { text: 'I have a Maruti Swift', lang: 'en' });
  c.final('I have a Maruti Swift.', 'en'); // a late final for the same utterance is not a second turn
  await sleep(50);
  assert.equal(ev.finals.length, 1);
  // Speech with no words: an empty final, so the turn is not held open.
  c.activity('ACTIVITY_START');
  c.activity('ACTIVITY_END');
  await waitFor(() => ev.finals.length === 2, 2000, 'empty final');
  assert.equal(ev.finals[1].text, '');
});

test('With no activity events, the first interim starts speech and the final ends it', async (t) => {
  const fake = await fakeGoogle();
  t.after(() => fake.close());
  const { ears, ev } = earsOn(fake);
  t.after(() => ears.close());
  await waitFor(() => ev.ready, 2000, 'ready');
  const c = fake.conns[0];
  c.interim('Hello');
  c.final('Hello there.', 'en');
  await waitFor(() => ev.ends === 1, 2000, 'end');
  assert.equal(ev.starts, 1);
  assert.equal(ev.finals[0].text, 'Hello there.');
});

test('A bad key (close 1007 before setupComplete) is fatal at once, with no retry', async (t) => {
  const fake = await fakeGoogle({ onSetup: (c) => c.ws.close(1007, 'API key not valid. Please pass a valid API key.') });
  t.after(() => fake.close());
  const { ears, ev } = earsOn(fake);
  t.after(() => ears.close());
  await waitFor(() => ev.errors.length, 2000, 'error');
  await sleep(50);
  assert.equal(fake.attempts(), 1);
  assert.equal(ev.errors.length, 1);
  assert.equal(ev.errors[0].fatal, true);
  assert.equal(ev.errors[0].creditUsedUp, false);
  assert.equal(ev.errors[0].provider, 'google');
  assert.ok(!String(ev.errors[0].message).includes(KEY));
});

test('A handshake refused with HTTP 403 (billing) is fatal at once and says creditUsedUp', async (t) => {
  const fake = await fakeGoogle({ refuse: () => 403 });
  t.after(() => fake.close());
  const { ears, ev } = earsOn(fake);
  t.after(() => ears.close());
  await waitFor(() => ev.errors.length, 2000, 'error');
  await sleep(50);
  assert.equal(fake.attempts(), 1);
  assert.equal(ev.errors[0].fatal, true);
  assert.equal(ev.errors[0].status, 403);
  assert.equal(ev.errors[0].creditUsedUp, true);
});

test('Quota used up mid-call (close 1011 RESOURCE_EXHAUSTED) is fatal with creditUsedUp', async (t) => {
  const fake = await fakeGoogle();
  t.after(() => fake.close());
  const { ears, ev } = earsOn(fake);
  t.after(() => ears.close());
  await waitFor(() => ev.ready, 2000, 'ready');
  fake.conns[0].ws.close(1011, 'RESOURCE_EXHAUSTED: You exceeded your current quota');
  await waitFor(() => ev.errors.length, 2000, 'error');
  assert.equal(ev.errors[0].fatal, true);
  assert.equal(ev.errors[0].creditUsedUp, true);
  assert.equal(fake.attempts(), 1);
});

test('A network blip is reconnected once (non-fatal), the second is fatal', async (t) => {
  const fake = await fakeGoogle();
  t.after(() => fake.close());
  const { ears, ev } = earsOn(fake);
  t.after(() => ears.close());
  await waitFor(() => ev.ready, 2000, 'ready');
  fake.conns[0].ws.terminate();
  await waitFor(() => fake.conns.length === 2 && fake.conns[1].setup, 2000, 'reconnect');
  assert.equal(ev.errors.length, 1);
  assert.equal(ev.errors[0].fatal, false);
  assert.equal(ev.errors[0].code, 'reconnecting');
  ears.push(Buffer.alloc(3200, 5));
  await waitFor(() => fake.conns[1].audio().length === 3200, 2000, 'audio on the new socket');
  fake.conns[1].ws.terminate();
  await waitFor(() => ev.errors.length === 2, 2000, 'fatal');
  assert.equal(ev.errors[1].fatal, true);
  assert.equal(ev.errors[1].creditUsedUp, false);
});

test('Keep-alive: silence goes out while no audio does', async (t) => {
  const fake = await fakeGoogle();
  t.after(() => fake.close());
  const { ears, ev } = earsOn(fake, { keepAliveMs: 60 });
  t.after(() => ears.close());
  await waitFor(() => ev.ready, 2000, 'ready');
  await waitFor(() => fake.conns[0].audio().length >= 3200, 2000, 'silence frame');
  assert.ok(fake.conns[0].audio().every((b) => b === 0));
});

test('goAway: a new session opens and takes over; the old one still delivers its final', async (t) => {
  const fake = await fakeGoogle();
  t.after(() => fake.close());
  const { ears, ev } = earsOn(fake, { drainMs: 200 });
  t.after(() => ears.close());
  await waitFor(() => ev.ready, 2000, 'ready');
  const old = fake.conns[0];
  old.send({ goAway: { timeLeft: '10s' } });
  await waitFor(() => fake.conns.length === 2 && fake.conns[1].setup, 2000, 'new session');
  await waitFor(() => old.messages.some((m) => m.realtimeInput && m.realtimeInput.audioStreamEnd), 2000, 'audioStreamEnd to the old one');
  old.final('Late words.', 'en');
  await waitFor(() => ev.finals.length === 1, 2000, 'late final');
  ears.push(Buffer.alloc(3200, 9));
  await waitFor(() => fake.conns[1].audio().length === 3200, 2000, 'audio to the new socket');
  assert.equal(ev.errors.length, 0);
  assert.equal(ev.ready, 1);
});

test('close() ends the session; nothing is called back afterwards and nothing reconnects', async (t) => {
  const fake = await fakeGoogle();
  t.after(() => fake.close());
  const { ears, ev } = earsOn(fake);
  await waitFor(() => ev.ready, 2000, 'ready');
  const c = fake.conns[0];
  ears.close();
  await waitFor(() => c.messages.some((m) => m.realtimeInput && m.realtimeInput.audioStreamEnd), 2000, 'stream end');
  c.final('too late', 'en');
  await sleep(60);
  assert.equal(ev.finals.length, 0);
  assert.equal(ev.errors.length, 0);
  assert.equal(fake.attempts(), 1);
  ears.close(); // twice is fine
});

test('classify: quota and billing are fatal with creditUsedUp; a network close is not fatal', () => {
  assert.deepEqual(classify({ closeCode: 1006 }), { fatal: false, creditUsedUp: false });
  assert.deepEqual(classify({ closeCode: 1011, text: 'Internal error' }), { fatal: false, creditUsedUp: false });
  assert.deepEqual(classify({ status: 429 }), { fatal: true, creditUsedUp: true });
  assert.deepEqual(classify({ closeCode: 1008, text: 'models/x is not found' }), { fatal: true, creditUsedUp: false });
  assert.deepEqual(classify({ status: 401 }), { fatal: true, creditUsedUp: false });
});
