'use strict';

// server/voice/gemini-lane.js against a fake Gemini Live server on a local port: the
// setup it sends, audio both ways, transcripts, interruptions, tool calls, session
// resumption and a refused voice. No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocketServer } = require('ws');
const { createGeminiLane, createResampler, setupMessage, settingsFrom } = require('../server/voice/gemini-lane');

const quiet = { info() {}, warn() {}, error() {} };

/** A fake Live endpoint. script(sock, msg, n) answers each client message; n counts sockets. */
async function fakeGemini(script = () => {}) {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  const seen = []; // { n, msg }
  let sockets = 0;
  wss.on('connection', (sock, req) => {
    const n = ++sockets;
    sock.key = req.headers['x-goog-api-key'];
    sock.on('message', (data) => {
      const msg = JSON.parse(String(data));
      seen.push({ n, msg, key: sock.key });
      script(sock, msg, n);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `ws://127.0.0.1:${server.address().port}`,
    seen,
    sockets: () => sockets,
    send: (obj) => wss.clients.forEach((s) => s.send(JSON.stringify(obj))),
    async close() {
      wss.clients.forEach((s) => s.terminate());
      await new Promise((r) => server.close(r));
    },
  };
}

const answerSetup = (sock, msg) => {
  if (msg.setup) sock.send(JSON.stringify({ setupComplete: {} }));
};

const until = async (test, ms = 2000) => {
  const start = Date.now();
  while (!test()) {
    if (Date.now() - start > ms) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
};

const ENV = { GEMINI_API_KEY: 'test-key', CARFIX_GEMINI_SILENCE_MS: '650', CARFIX_GEMINI_START_SENS: 'low' };

test('The setup asks for audio, BLOCKING tools, both transcriptions, low start sensitivity, resumption and compression', async () => {
  const g = await fakeGemini(answerSetup);
  try {
    const lane = createGeminiLane({ lang: 'ta', systemInstruction: 'SYS', tools: [{ name: 'get_quote', parameters: { type: 'OBJECT', properties: {} } }], env: ENV, url: g.url, log: quiet });
    await lane.ready;
    const { setup } = g.seen[0].msg;
    assert.equal(g.seen[0].key, 'test-key');
    assert.equal(setup.model, 'models/gemini-4-live');
    assert.deepEqual(setup.generationConfig.responseModalities, ['AUDIO']);
    // Tamil: Google's default voice, set up as in the benchmark (no speechConfig at all).
    assert.equal(setup.generationConfig.speechConfig, undefined);
    const { setupMessage, settingsFrom } = require('../server/voice/gemini-lane');
    const en = setupMessage({ settings: settingsFrom(ENV), lang: 'en', systemInstruction: 'S', tools: [] }).setup;
    assert.equal(en.generationConfig.speechConfig.languageCode, 'en-IN');
    assert.equal(en.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'en-in-csagent-2');
    assert.equal(setup.tools[0].functionDeclarations[0].behavior, 'BLOCKING');
    assert.deepEqual(setup.inputAudioTranscription, {});
    assert.deepEqual(setup.outputAudioTranscription, {});
    const vad = setup.realtimeInputConfig.automaticActivityDetection;
    assert.equal(vad.startOfSpeechSensitivity, 'START_SENSITIVITY_LOW');
    assert.equal(vad.silenceDurationMs, 650);
    assert.deepEqual(setup.sessionResumption, {});
    assert.deepEqual(setup.contextWindowCompression, { slidingWindow: {} });
    assert.equal(setup.systemInstruction.parts[0].text, 'SYS');
    lane.close();
  } finally {
    await g.close();
  }
});

test('Settings: the model, sensitivities and silence come from the environment, with safe defaults', () => {
  const s = settingsFrom({ GEMINI_LIVE_MODEL: 'gemini-3.8-live', CARFIX_GEMINI_START_SENS: 'HIGH', CARFIX_GEMINI_SILENCE_MS: '5' });
  assert.equal(s.model, 'gemini-3.8-live');
  assert.equal(s.startSensitivity, 'START_SENSITIVITY_HIGH');
  assert.equal(s.silenceMs, 500); // out of range: the default
  assert.equal(settingsFrom({}).endSensitivity, 'END_SENSITIVITY_LOW');
  const m = setupMessage({ settings: settingsFrom({}), lang: 'en', systemInstruction: 'x', tools: [], handle: 'h1', voice: false });
  assert.deepEqual(m.setup.sessionResumption, { handle: 'h1' });
  assert.equal(m.setup.generationConfig.speechConfig.voiceConfig, undefined);
});

test('Caller audio goes up as 16 kHz PCM; reply audio comes back resampled to 16 kHz; transcripts, interruptions and turns reach the callbacks', async () => {
  const g = await fakeGemini(answerSetup);
  try {
    const got = { audio: [], heard: [], said: [], interrupted: 0, turns: 0 };
    const lane = createGeminiLane({
      env: ENV,
      url: g.url,
      log: quiet,
      on: {
        audio: (pcm) => got.audio.push(pcm),
        heard: (x) => got.heard.push(x.text),
        said: (x) => got.said.push(x.text),
        interrupted: () => got.interrupted++,
        turnComplete: () => got.turns++,
      },
    });
    await lane.ready;
    lane.push(Buffer.alloc(3200, 1));
    await until(() => g.seen.some((s) => s.msg.realtimeInput));
    const up = g.seen.find((s) => s.msg.realtimeInput).msg.realtimeInput.audio;
    assert.equal(up.mimeType, 'audio/pcm;rate=16000');
    assert.equal(Buffer.from(up.data, 'base64').length, 3200);
    const pcm24 = Buffer.alloc(2400 * 2); // 100 ms at 24 kHz
    g.send({ serverContent: { inputTranscription: { text: 'my brakes' } } });
    g.send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24.toString('base64') } }] } } });
    g.send({ serverContent: { outputTranscription: { text: 'Which car?' } } });
    g.send({ serverContent: { interrupted: true } });
    g.send({ serverContent: { turnComplete: true } });
    await until(() => got.turns === 1);
    const out = Buffer.concat(got.audio);
    assert.ok(Math.abs(out.length / 2 - 1600) <= 1, `about 1600 samples at 16 kHz, got ${out.length / 2}`);
    assert.deepEqual(got.heard, ['my brakes']);
    assert.deepEqual(got.said, ['Which car?']);
    assert.equal(got.interrupted, 1);
    lane.close();
  } finally {
    await g.close();
  }
});

test('Tool calls reach the conductor; the answer goes back as a toolResponse with the same id', async () => {
  const g = await fakeGemini(answerSetup);
  try {
    let calls = null;
    const lane = createGeminiLane({ env: ENV, url: g.url, log: quiet, on: { toolCalls: (list) => (calls = list) } });
    await lane.ready;
    g.send({ toolCall: { functionCalls: [{ id: 'fc1', name: 'get_quote', args: {} }] } });
    await until(() => calls);
    assert.deepEqual(calls, [{ id: 'fc1', name: 'get_quote', args: {} }]);
    lane.respond('fc1', 'get_quote', { ok: true, low: '₹1,800' });
    await until(() => g.seen.some((s) => s.msg.toolResponse));
    const r = g.seen.find((s) => s.msg.toolResponse).msg.toolResponse.functionResponses[0];
    assert.deepEqual(r, { id: 'fc1', name: 'get_quote', response: { result: { ok: true, low: '₹1,800' } } });
    lane.sendText('hello');
    await until(() => g.seen.some((s) => s.msg.clientContent));
    assert.deepEqual(g.seen.find((s) => s.msg.clientContent).msg.clientContent, { turns: [{ role: 'user', parts: [{ text: 'hello' }] }], turnComplete: true });
    lane.close();
  } finally {
    await g.close();
  }
});

test('goAway: a new socket resumes the session with the latest handle', async () => {
  const g = await fakeGemini(answerSetup);
  try {
    let resumed = 0;
    let error = null;
    const lane = createGeminiLane({ env: ENV, url: g.url, log: quiet, on: { resumed: () => resumed++, error: (e) => (error = e) } });
    await lane.ready;
    g.send({ sessionResumptionUpdate: { newHandle: 'handle-7', resumable: true } });
    await new Promise((r) => setTimeout(r, 30));
    g.send({ goAway: { timeLeft: '10s' } });
    await until(() => resumed === 1);
    const second = g.seen.filter((s) => s.msg.setup).at(-1);
    assert.equal(second.n, 2);
    assert.deepEqual(second.msg.setup.sessionResumption, { handle: 'handle-7' });
    assert.equal(error, null);
    lane.close();
  } finally {
    await g.close();
  }
});

test('A socket that drops with no resumption handle is an error (the conductor falls back)', async () => {
  const g = await fakeGemini(answerSetup);
  try {
    let error = null;
    const lane = createGeminiLane({ env: ENV, url: g.url, log: quiet, on: { error: (e) => (error = e) } });
    await lane.ready;
    await g.close();
    await until(() => error);
    assert.equal(error.code, 'closed');
    assert.ok(lane.closed);
  } finally {
    await g.close().catch(() => {});
  }
});

test('No key, a refused setup or a silent server: ready rejects with a code', async () => {
  await assert.rejects(createGeminiLane({ env: {}, log: quiet }).ready, (e) => e.code === 'no_key');
  const refusing = await fakeGemini((sock, msg) => msg.setup && sock.close(1008, 'models/x is not found'));
  try {
    await assert.rejects(createGeminiLane({ env: ENV, url: refusing.url, log: quiet }).ready, (e) => e.code === 'setup_refused');
  } finally {
    await refusing.close();
  }
  const silent = await fakeGemini(() => {});
  try {
    await assert.rejects(createGeminiLane({ env: ENV, url: silent.url, log: quiet, setupTimeoutMs: 100 }).ready, (e) => e.code === 'setup_timeout');
  } finally {
    await silent.close();
  }
});

test('A voice name the API refuses: one retry without it', async () => {
  const g = await fakeGemini((sock, msg) => {
    if (!msg.setup) return;
    if (msg.setup.generationConfig.speechConfig.voiceConfig) sock.close(1007, 'Invalid voice name');
    else sock.send(JSON.stringify({ setupComplete: {} }));
  });
  try {
    const lane = createGeminiLane({ env: ENV, url: g.url, log: quiet });
    await lane.ready;
    assert.equal(g.sockets(), 2);
    lane.close();
  } finally {
    await g.close();
  }
});

test('The resampler: 24 kHz to 16 kHz, seamless across chunks of any size', () => {
  const ramp = Buffer.alloc(2400 * 2);
  for (let i = 0; i < 2400; i++) ramp.writeInt16LE(i * 10, i * 2);
  const whole = createResampler()(ramp);
  const r = createResampler();
  const parts = [];
  for (let off = 0; off < ramp.length; off += 333) parts.push(r(ramp.subarray(off, off + 333))); // odd sizes too
  const joined = Buffer.concat(parts);
  assert.equal(whole.length, joined.length);
  assert.ok(Math.abs(whole.length / 2 - 1600) <= 1);
  for (let k = 0; k < whole.length / 2; k++) assert.ok(Math.abs(whole.readInt16LE(k * 2) - joined.readInt16LE(k * 2)) <= 1);
  assert.equal(whole.readInt16LE(2), 15); // sample 1 at 16 kHz is input sample 1.5: halfway between 10 and 20
});
