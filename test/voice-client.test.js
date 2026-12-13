'use strict';

// The browser voice client (public/voice-client.js) and its microphone worklet
// (public/voice-worklet.js): the pure parts directly, then the whole client in
// Node against the real voice socket server, with small fakes standing in for
// the browser's audio objects. No real microphone or speaker is involved.

const h = require('./voice-helpers'); // first: it clears the provider keys

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const CV = require('../public/voice-client.js');
const { createResampler, createMicFramer, floatTo16 } = require('../public/voice-worklet.js');
const { readUpFrame } = require('../server/voice/session');

async function waitFor(fn, ms = 3000, what = 'condition') {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- the wire format ---------- */

test('Microphone frames pack exactly as the server reads them', () => {
  const pcm = Int16Array.from([0, 1, -1, 32767, -32768, 1234]);
  const buf = CV.packUpFrame(7, 1500, pcm);
  assert.equal(buf.byteLength, 8 + 12);
  const read = readUpFrame(Buffer.from(buf), 3200);
  assert.equal(read.seq, 7);
  assert.equal(read.captureMs, 1500);
  assert.deepEqual([...new Int16Array(read.pcm.buffer.slice(read.pcm.byteOffset, read.pcm.byteOffset + read.pcm.length))], [...pcm]);
  const bytes = new Uint8Array(buf);
  assert.deepEqual([...bytes.subarray(0, 8)], [7, 0, 0, 0, 0xdc, 0x05, 0, 0], 'little-endian header');
  assert.equal(new DataView(buf).getUint32(0, true), 7);
  // seq wraps as a u32
  assert.equal(new DataView(CV.packUpFrame(2 ** 32, 0, pcm)).getUint32(0, true), 0);
});

test('Frames unpack from any byte offset; short or odd frames are refused', () => {
  const pcm = Int16Array.from([100, -200, 300]);
  const packed = Buffer.from(CV.packUpFrame(9, 42, pcm));
  const pool = Buffer.alloc(packed.length + 1);
  packed.copy(pool, 1);
  const odd = pool.subarray(1); // a view starting at an odd offset
  for (const input of [packed, odd, new Uint8Array(packed).buffer]) {
    const f = CV.unpackUpFrame(input);
    assert.equal(f.seq, 9);
    assert.equal(f.captureMs, 42);
    assert.deepEqual([...f.pcm], [100, -200, 300]);
  }
  assert.equal(CV.unpackUpFrame(new ArrayBuffer(9)), null);
  assert.equal(CV.unpackUpFrame(new ArrayBuffer(11)), null);
  assert.equal(CV.unpackUpFrame('nope'), null);
});

test('Clause audio chunks unpack; chunks join only when all are there', () => {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(3, 0);
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(2, 6);
  const msg = Buffer.concat([header, Buffer.from([9, 8, 7])]);
  const p = CV.unpackAudioChunk(new Uint8Array(msg).buffer);
  assert.deepEqual({ genId: p.genId, clauseId: p.clauseId, chunk: p.chunk, bytes: [...p.bytes] }, { genId: 3, clauseId: 1, chunk: 2, bytes: [9, 8, 7] });
  assert.equal(CV.unpackAudioChunk(new ArrayBuffer(4)), null);

  const a = Uint8Array.from([1, 2]);
  const b = Uint8Array.from([3]);
  assert.deepEqual([...CV.joinChunks([a, b], 2)], [1, 2, 3]);
  assert.equal(CV.joinChunks([a, undefined, b], 3), null, 'a missing chunk');
  assert.equal(CV.joinChunks([a], 2), null, 'too few');
  assert.deepEqual([...CV.pcm16ToFloat32(Int16Array.from([16384, -32768]))], [0.5, -1]);
});

/* ---------- the worklet's maths ---------- */

function stream(resampler, input, blockSizes) {
  const out = [];
  let i = 0;
  let k = 0;
  while (i < input.length) {
    const n = blockSizes[k++ % blockSizes.length];
    out.push(...resampler.push(input.subarray(i, i + n)));
    i += n;
  }
  return Float32Array.from(out);
}

test('The resampler gives the same result in any block sizes, and keeps level and pitch', () => {
  for (const rate of [48000, 44100, 8000, 16000]) {
    const input = new Float32Array(rate / 2);
    for (let i = 0; i < input.length; i++) input[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / rate) + 0.1;
    const whole = createResampler(rate, 16000).push(input);
    const pieces = stream(createResampler(rate, 16000), input, [128, 7, 300, 1, 999]);
    assert.ok(Math.abs(whole.length - 8000) <= 2, `${rate}: about 8000 samples, got ${whole.length}`);
    assert.equal(pieces.length, whole.length, `${rate}: same length in pieces`);
    for (let i = 0; i < whole.length; i++) assert.ok(Math.abs(pieces[i] - whole[i]) < 1e-5, `${rate}: sample ${i}`);
    // The average (0.1) and the pitch (440 Hz = 880 zero crossings a second around the mean) survive.
    const mean = whole.reduce((s, x) => s + x, 0) / whole.length;
    assert.ok(Math.abs(mean - 0.1) < 0.01, `${rate}: level ${mean}`);
    let crossings = 0;
    for (let i = 1; i < whole.length; i++) if (whole[i - 1] - 0.1 < 0 !== whole[i] - 0.1 < 0) crossings += 1;
    assert.ok(Math.abs(crossings - 440) <= 3, `${rate}: ${crossings} crossings in 0.5 s`);
  }
});

test('The framer posts 60 ms PCM16 frames with their start sample, and 20 ms levels', () => {
  const posted = [];
  const framer = createMicFramer({ inRate: 48000, frameMs: 60, levelMs: 20, post: (msg, transfer) => posted.push({ msg, transfer }) });
  const second = new Float32Array(48000);
  for (let i = 0; i < second.length; i++) second[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / 48000);
  for (let i = 0; i < second.length; i += 128) framer.push(second.subarray(i, i + 128));
  const frames = posted.filter((p) => p.msg.type === 'frame');
  const levels = posted.filter((p) => p.msg.type === 'level');
  assert.equal(frames.length, 16); // 16,000 samples / 960
  assert.ok(frames.every((f, i) => f.msg.pcm instanceof Int16Array && f.msg.pcm.length === 960 && f.msg.at === i * 960));
  assert.ok(frames.every((f) => f.transfer[0] === f.msg.pcm.buffer), 'frames are transferred, not copied');
  assert.equal(levels.length, 50);
  for (const l of levels) assert.ok(Math.abs(l.msg.rms - 0.3536) < 0.02, `rms ${l.msg.rms}`);
  assert.equal(floatTo16(2), 32767);
  assert.equal(floatTo16(-2), -32767);
  assert.equal(floatTo16(0), 0);
});

test('The worklet file registers carfix-mic and frames audio inside an AudioWorklet scope', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'voice-worklet.js'), 'utf8');
  const registered = {};
  class AudioWorkletProcessor {
    constructor() {
      this.port = { posted: [], postMessage: (m) => this.port.posted.push(m), onmessage: null };
    }
  }
  const scope = { AudioWorkletProcessor, sampleRate: 44100, registerProcessor: (name, cls) => (registered[name] = cls) };
  vm.runInNewContext(src, scope);
  assert.ok(registered['carfix-mic']);
  const p = new registered['carfix-mic']({ processorOptions: { frameMs: 60, levelMs: 20 } });
  const block = new Float32Array(128).fill(0.25);
  for (let i = 0; i < 400; i++) assert.equal(p.process([[block]]), true);
  const frames = p.port.posted.filter((m) => m.type === 'frame');
  assert.ok(frames.length >= 18, `${frames.length} frames from 1.16 s`);
  assert.ok(frames.every((f) => f.pcm.length === 960 && f.pcm.every((s) => Math.abs(s - 8192) <= 1)));
  p.port.onmessage({ data: { type: 'stop' } });
  assert.equal(p.process([[block]]), false, 'stopped');
  assert.equal(p.process([[]]), false);
});

test('The client script loads as a plain browser script and exposes one global', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'voice-client.js'), 'utf8');
  const scope = { document: { currentScript: { src: 'https://carfix.example/js/voice-client.js' } }, URL };
  vm.runInNewContext(src, scope);
  assert.equal(typeof scope.CarfixVoice.connect, 'function');
  assert.equal(scope.CarfixVoice.version, 1);
  assert.deepEqual(Object.keys(scope).sort(), ['CarfixVoice', 'URL', 'document']);
});

/* ---------- interruption and the jitter buffer ---------- */

test('Interruption: a cough ducks then restores; sustained speech ducks then stops; nothing when not armed', () => {
  // The defaults: a 400 ms burst (a person nearby, a "hmm") ducks the agent but never stops it.
  const def = CV.createBargeDetector();
  def.arm();
  assert.deepEqual(Array(20).fill(0.2).map((l) => def.update(l, 20)).filter(Boolean), ['duck']);
  assert.deepEqual(Array(20).fill(0.2).map((l) => def.update(l, 20)).filter(Boolean), ['stop'], 'stops past 700 ms');
  const d = CV.createBargeDetector({ threshold: 0.04, duckMs: 100, stopMs: 200, gapMs: 60 });
  const feed = (levels) => levels.map((l) => d.update(l, 20)).filter(Boolean);

  assert.deepEqual(feed(Array(20).fill(0.5)), [], 'not armed: the agent is silent');
  d.arm();
  assert.deepEqual(feed([0.01, 0.02, 0.03]), [], 'below the raised threshold');
  assert.deepEqual(feed([0.2, 0.2, 0.2, 0.2, 0.2]), ['duck'], 'ducks at 100 ms');
  assert.deepEqual(feed([0, 0, 0, 0]), ['restore'], 'a cough: back to full volume');
  assert.equal(d.state, 'idle');

  assert.deepEqual(feed(Array(10).fill(0.2)), ['duck', 'stop'], 'sustained 200 ms stops');
  assert.equal(d.state, 'stopped');
  assert.deepEqual(feed(Array(10).fill(0.2)), [], 'quiet after stopping');

  d.disarm();
  d.arm();
  assert.deepEqual(feed([0.2, 0.2, 0.2, 0.2, 0.2, 0, 0, 0.2, 0.2, 0.2, 0.2, 0.2]), ['duck', 'stop'], 'a 40 ms dip between syllables does not reset');
  d.disarm();
  d.arm();
  feed(Array(5).fill(0.2));
  assert.equal(d.disarm(), 'restore', 'disarming a ducked voice restores it');

  const strict = CV.createBargeDetector({ threshold: 0.3, duckMs: 40, stopMs: 80 });
  strict.arm();
  assert.equal(strict.update(0.2, 20), null);
  assert.equal(strict.update(0.4, 20), null);
  assert.equal(strict.update(0.4, 20), 'duck');
  assert.equal(strict.update(0.4, 40), 'stop');
});

test('The jitter planner plays 100 ms behind, back to back, and drops rather than queue', () => {
  const j = CV.createJitterPlanner({ targetMs: 100, maxMs: 250 });
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  assert.ok(near(j.place(10, 0.06), 10.1));
  assert.ok(near(j.place(10, 0.06), 10.16));
  assert.ok(near(j.place(10, 0.06), 10.22));
  assert.equal(j.place(10, 0.06), null, '280 ms ahead: dropped');
  assert.ok(near(j.place(10.1, 0.06), 10.28), 'time moved on: fits again');
  assert.ok(near(j.place(11, 0.06), 11.1), 'ran dry: start again 100 ms ahead');
  assert.deepEqual(j.stats, { placed: 5, dropped: 1, underruns: 1 });
  j.reset();
  assert.ok(near(j.place(12, 0.06), 12.1));
});

test('Pings: the line is judged only on an unanswered ping, never on a late timer', () => {
  const watch = () => {
    const w = CV.createPingWatch({ everyMs: 10000, timeoutMs: 20000 });
    w.start(0);
    return w;
  };

  // Normal ticks every 10 s, each pong prompt: a ping every tick, never lost.
  let w = watch();
  for (let t = 10000; t <= 100000; t += 10000) {
    assert.equal(w.tick(t), 'ping', `tick at ${t}`);
    w.pong(t + 30);
  }

  // A tick 60 s late (a hidden tab's timer), with a prompt pong: it pings and stays up.
  // (The old check, "60 s since the last pong", closed the line here.)
  w = watch();
  assert.equal(w.tick(10000), 'ping');
  w.pong(10030);
  assert.equal(w.tick(70000), 'ping');
  w.pong(70040);
  assert.equal(w.tick(80000), 'ping');

  // A late tick while the ping before it is still unanswered (its pong may be queued
  // behind this tick): it asks again rather than judging.
  w = watch();
  assert.equal(w.tick(10000), 'ping');
  assert.equal(w.tick(70000), 'ping');
  assert.equal(w.waiting, true);
  w.pong(70010);
  assert.equal(w.waiting, false);
  assert.equal(w.tick(80000), 'ping');

  // A ping that is never answered, on punctual ticks: lost 20 s after it went out.
  w = watch();
  assert.equal(w.tick(10000), 'ping');
  assert.equal(w.tick(20000), 'wait');
  assert.equal(w.tick(30000), 'lost');

  // A tab asleep for six minutes (ticks once a minute, no pong gets through), then it answers.
  w = watch();
  assert.equal(w.tick(10000), 'ping');
  for (let t = 70000; t <= 370000; t += 60000) assert.equal(w.tick(t), 'ping', `asleep, tick at ${t}`);
  w.pong(370050);
  assert.equal(w.tick(380000), 'ping');
  w.pong(380020);
  assert.equal(w.tick(390000), 'ping');

  // The same sleep, but the line died meanwhile: found 20 s after waking, on punctual ticks.
  w = watch();
  assert.equal(w.tick(10000), 'ping');
  for (let t = 70000; t <= 370000; t += 60000) assert.equal(w.tick(t), 'ping');
  assert.equal(w.tick(380000), 'wait');
  assert.equal(w.tick(390000), 'lost');

  // ready.limits can change the interval; a ping already out stays out.
  w = watch();
  assert.equal(w.tick(10000), 'ping');
  w.start(10010, 30);
  assert.equal(w.tick(10040), 'wait');
  let t = 10040;
  let act;
  do {
    t += 30;
    act = w.tick(t);
  } while (act === 'wait');
  assert.deepEqual([act, t - 10000 >= 20000, t - 10000 < 20030], ['lost', true, true], '20 s after the ping, at the new 30 ms beat');
  w = CV.createPingWatch({ everyMs: 30, timeoutMs: 150 });
  w.start(0);
  assert.equal(w.tick(30), 'ping');
  assert.equal(w.tick(2000), 'ping', 'over a second late at a 30 ms beat: asks again');
});

test('Every close code in the contract becomes a clear reason, with an error where one is due', () => {
  const d = CV.describeClose;
  assert.deepEqual(d(1000, 'caller_done', { ended: { reason: 'caller_done' } }), { error: null, reason: 'caller_done' });
  assert.deepEqual(d(1000, 'hangup'), { error: null, reason: 'hangup' });
  assert.deepEqual(d(1000, ''), { error: null, reason: 'closed' });
  const code = (c, reason, role) => d(c, reason, { role }).error.code;
  assert.equal(code(1001, 'server_restart'), 'server_restart');
  assert.equal(code(1001, ''), 'server_restart', 'our side going down: "Tap to call again"');
  assert.match(d(1001, '').error.message, /dropped on our side\. Tap to call again/);
  assert.equal(d(1001, '').error.retry, true);
  assert.deepEqual(
    { ...d(4409, 'replaced', { role: 'customer' }), error: d(4409, 'replaced', { role: 'customer' }).error.code },
    { error: 'call_replaced', reason: 'replaced' },
  );
  assert.equal(d(4409, 'replaced', { role: 'customer' }).error.message, 'You called from another device.');
  assert.equal(code(1006, ''), 'connection_lost');
  assert.equal(code(1009, ''), 'message_too_big');
  assert.equal(code(1011, 'conductor_unavailable'), 'conductor_unavailable');
  assert.equal(code(1013, 'server_busy'), 'server_busy');
  assert.equal(code(4400, 'protocol_error'), 'protocol_error');
  assert.equal(code(4401, 'bad_token'), 'bad_token');
  assert.equal(code(4401, 'token_expired'), 'token_expired');
  assert.equal(code(4408, 'hello_timeout'), 'hello_timeout');
  assert.equal(code(4409, 'session_in_use', 'customer'), 'session_in_use');
  assert.equal(code(4409, 'replaced', 'desk'), 'replaced');
  assert.equal(code(4410, 'session_ended'), 'session_ended');
  assert.equal(code(4426, 'unsupported_version'), 'unsupported_version');
  assert.equal(code(4429, 'too_many_messages'), 'too_many_messages');
  assert.equal(code(4999, ''), 'connection_lost', 'anything unknown is a lost connection');
  assert.equal(d(1013, 'server_busy').error.retry, true);
  assert.equal(d(4401, 'token_expired').error.retry, true);
  assert.equal(d(4401, 'bad_token').error.retry, false);
  assert.ok(d(4410, '').error.message.length > 10, 'a sentence to show');
});

/* ---------- the whole client in Node, against the real voice socket ---------- */

class FakeParam {
  constructor(v) {
    this.value = v;
  }
  setTargetAtTime(v) {
    this.value = v;
  }
  setValueAtTime(v) {
    this.value = v;
  }
  linearRampToValueAtTime(v) {
    this.value = v;
  }
  exponentialRampToValueAtTime(v) {
    this.value = v;
  }
}
class FakeNode {
  constructor(ctx) {
    this.ctx = ctx;
  }
  connect(n) {
    return n;
  }
  disconnect() {}
}
class FakeSource extends FakeNode {
  start(at) {
    this.startAt = at;
    this.ctx.sources.push(this);
  }
  stop() {
    this.stopped = true;
  }
}
const contexts = [];
class FakeAudioContext {
  constructor() {
    this.state = 'running';
    this.currentTime = 0;
    this.sampleRate = 48000;
    this.destination = new FakeNode(this);
    this.sources = [];
    this.gains = [];
    this.oscillators = 0;
    this.noteStarts = [];
    this.audioWorklet = { addModule: async (url) => (this.workletUrl = url) };
    contexts.push(this);
  }
  createGain() {
    const g = Object.assign(new FakeNode(this), { gain: new FakeParam(1) });
    this.gains.push(g);
    return g;
  }
  createBufferSource() {
    return new FakeSource(this);
  }
  createBuffer(channels, n, rate) {
    const data = new Float32Array(n);
    return { duration: n / rate, sampleRate: rate, length: n, getChannelData: () => data };
  }
  decodeAudioData(ab) {
    return Promise.resolve({ duration: 0.5, decodedBytes: ab.byteLength });
  }
  createMediaStreamSource() {
    return new FakeNode(this);
  }
  createOscillator() {
    this.oscillators += 1;
    const ctx = this;
    return Object.assign(new FakeNode(this), {
      frequency: new FakeParam(0),
      start(at) {
        ctx.noteStarts.push(at);
      },
      stop() {},
    });
  }
  createBiquadFilter() {
    return Object.assign(new FakeNode(this), { frequency: new FakeParam(0) });
  }
  resume() {
    this.state = 'running';
    return Promise.resolve();
  }
  close() {
    this.state = 'closed';
    return Promise.resolve();
  }
}
class FakeWorkletNode extends FakeNode {
  constructor(ctx, name, opts) {
    super(ctx);
    this.name = name;
    this.opts = opts;
    this.posted = [];
    this.port = { onmessage: null, postMessage: (m) => this.posted.push(m) };
    ctx.mic = this;
  }
}

let micMode = 'ok'; // 'ok' | 'denied'
const tracks = [];
function installBrowserFakes() {
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeWorkletNode;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      mediaDevices: {
        async getUserMedia(constraints) {
          if (micMode === 'denied') throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
          const track = { enabled: true, stopped: false, constraints, stop() { this.stopped = true; }, getSettings: () => ({ echoCancellation: true }) };
          tracks.push(track);
          return { getTracks: () => [track], getAudioTracks: () => [track] };
        },
      },
    },
  });
}
installBrowserFakes();

/** Microphone input for a client's context: frames and levels, as the worklet posts them. */
const mic = (ctx) => ({
  frame(pcm, at) {
    ctx.mic.port.onmessage({ data: { type: 'frame', pcm, at } });
  },
  level(rms, times = 1) {
    for (let i = 0; i < times; i++) ctx.mic.port.onmessage({ data: { type: 'level', rms } });
  },
});

/** Let every clause that is playing come to its natural end. */
function finishPlaying(ctx) {
  for (const s of ctx.sources) {
    if (s.ended || s.stopped || !s.onended || !s.buffer || s.buffer.decodedBytes === undefined) continue;
    s.ended = true;
    s.onended();
  }
}
const playingNow = (ctx) => ctx.sources.filter((s) => s.buffer && s.buffer.decodedBytes !== undefined && !s.ended && !s.stopped);

function recorder() {
  const events = [];
  const on = {};
  for (const name of ['ready', 'state', 'partial', 'final', 'say', 'caption', 'lane', 'hold', 'ended', 'error', 'queue', 'offer', 'connected', 'callEnded', 'level', 'interrupted', 'playing', 'clear', 'event', 'resumed']) {
    on[name] = (data) => events.push({ name, data });
  }
  const of = (name) => events.filter((e) => e.name === name).map((e) => e.data);
  const wait = (name, test = () => true, ms) => waitFor(() => events.find((e) => e.name === name && !e.seen && test(e.data) && (e.seen = true)), ms, name).then((e) => e.data);
  return { events, on, of, wait };
}

test('A spoken call: hello, the greeting played with played reports, microphone frames, a turn, voice interruption, hang-up', async (t) => {
  const ears = h.fakeEars();
  const srv = await h.voiceServer({ createEars: ears.createEars, mouth: h.fakeMouth({ size: 20000 }), log: h.quietLog() });
  t.after(() => srv.close());
  const r = recorder();
  const before = contexts.length;
  const call = await CV.connect({ session: { wsUrl: srv.url(h.customerToken()) }, role: 'customer', lang: 'en', on: r.on });
  const ctx = contexts[before];

  assert.equal(call.role, 'customer');
  assert.equal(call.microphone, true);
  assert.ok(ctx.workletUrl.endsWith('voice-worklet.js'));
  assert.deepEqual(tracks.at(-1).constraints.audio, { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 });
  const lane = await r.wait('lane');
  assert.deepEqual([lane.value, lane.listen, lane.speak], ['cascade', 'server', 'server']);

  // The greeting: two clauses, each decoded and played in order, with played reports.
  const say = await r.wait('say', (m) => m.promptId === 'greet');
  assert.equal(say.clauses.length, 2);
  await waitFor(() => playingNow(ctx).length === 1, 3000, 'clause 0 playing');
  assert.deepEqual(r.of('caption').map((x) => [x.clauseId, x.voice]), [[0, 'server']]);
  finishPlaying(ctx);
  await waitFor(() => r.of('caption').length === 2, 3000, 'clause 1 playing');
  finishPlaying(ctx);
  await r.wait('state', (m) => m.value === 'listening'); // only after `played ended` for the last clause

  // Microphone frames reach speech to text, numbered in order.
  const m = mic(ctx);
  const pcm = Int16Array.from({ length: 960 }, (_, i) => i - 480);
  m.frame(pcm, 0);
  m.frame(pcm, 960);
  m.frame(pcm, 1920);
  const e = ears.made[0];
  await waitFor(() => e.frames.length === 3, 3000, 'frames at the ears');
  assert.deepEqual(e.frames.map((f) => f.meta), [
    { seq: 0, captureMs: 0 },
    { seq: 1, captureMs: 60 },
    { seq: 2, captureMs: 120 },
  ]);
  assert.deepEqual([...new Int16Array(e.frames[0].pcm.buffer.slice(e.frames[0].pcm.byteOffset, e.frames[0].pcm.byteOffset + 1920))], [...pcm]);

  // The server's transcript comes through as events.
  e.opts.onSpeechStart();
  e.opts.onPartial({ text: 'my brakes', lang: 'en' });
  e.opts.onSpeechEnd();
  e.opts.onFinal({ text: 'my brakes squeak', lang: 'en' });
  assert.equal((await r.wait('partial')).text, 'my brakes');
  assert.equal((await r.wait('final')).text, 'my brakes squeak');

  // The reply starts; the caller talks over it: duck at 150 ms, stop at 700 ms, barge_in.
  await r.wait('say', (x) => x.promptId === 'echo');
  await waitFor(() => playingNow(ctx).length === 1, 3000, 'the reply playing');
  const speech = ctx.sources.at(-1);
  const agentVoice = ctx.gains[1]; // master, then the agent's voice
  m.level(0.3, 8);
  assert.equal(agentVoice.gain.value, 0.25, 'ducked at 160 ms');
  assert.ok(!speech.stopped && r.of('interrupted').length === 0, 'not stopped yet');
  m.level(0.3, 28);
  const stop = await r.wait('interrupted');
  assert.deepEqual([stop.by, stop.genId, stop.clauseId], ['voice', 2, 0]);
  assert.equal(speech.stopped, true);
  assert.equal(agentVoice.gain.value, 1, 'volume back for the next reply');
  await r.wait('state', (x) => x.value === 'listening'); // the server took the barge_in
  assert.equal(call.stats().bargeIns, 1);

  // Hang up: the server ends the call; the microphone and audio are released.
  const ended = await call.hangUp();
  assert.equal(ended.reason, 'hangup');
  assert.equal(r.of('ended').length, 1);
  assert.equal(tracks.at(-1).stopped, true, 'microphone released');
  assert.equal(ctx.state, 'closed', 'audio released');
  assert.equal(e.closed, true, 'the server closed its ears');
  assert.equal(r.of('error').length, 0, JSON.stringify(r.of('error')));
});

test('A cough over the agent ducks and restores without interrupting; a tap interrupts', async (t) => {
  const ears = h.fakeEars();
  const srv = await h.voiceServer({ createEars: ears.createEars, mouth: h.fakeMouth(), log: h.quietLog() });
  t.after(() => srv.close());
  const r = recorder();
  const before = contexts.length;
  const call = await CV.connect({ session: async () => ({ wsUrl: srv.url(h.customerToken()) }), on: r.on });
  const ctx = contexts[before];
  await waitFor(() => playingNow(ctx).length === 1, 3000, 'the greeting playing');
  const m = mic(ctx);
  m.level(0.3, 6); // 120 ms: ducked
  m.level(0.0, 4); // quiet: restored
  await sleep(50);
  assert.equal(r.of('interrupted').length, 0);
  assert.equal(playingNow(ctx).length, 1, 'still playing');

  assert.equal(call.interrupt(), true);
  const stop = await r.wait('interrupted');
  assert.deepEqual([stop.by, stop.genId, stop.clauseId], ['tap', 1, 0]);
  assert.equal(call.interrupt(), false, 'nothing left to interrupt');
  await r.wait('state', (x) => x.value === 'listening');
  await call.hangUp();
});

test('Typed turns, and the browser-voice lane when the server can neither hear nor speak', async (t) => {
  const srv = await h.voiceServer({ log: h.quietLog() }); // no ears, no mouth
  t.after(() => srv.close());
  const r = recorder();
  const before = contexts.length;
  const call = await CV.connect({ session: { wsUrl: srv.url(h.customerToken()) }, role: 'customer', lang: 'en', on: r.on });
  const ctx = contexts[before];
  const lane = await r.wait('lane');
  assert.deepEqual([lane.value, lane.listen, lane.speak], ['browser-voice', 'client', 'client']);
  // No speechSynthesis in Node: each clause is shown and reported as played, so the call moves on.
  await r.wait('state', (x) => x.value === 'listening');
  assert.deepEqual(r.of('caption').map((x) => x.voice), ['none', 'none']);

  // The server cannot hear: no frames go up.
  mic(ctx).frame(new Int16Array(960), 0);
  await sleep(30);
  assert.equal(call.stats().framesSent, 0);
  assert.equal(srv.gateway.sessions.get(call.sessionId || [...srv.gateway.sessions.keys()][0]).lastSeq, -1);

  assert.equal(call.sendText('  hello   there '), true);
  const fin = await r.wait('final');
  assert.deepEqual([fin.text, fin.source], ['hello there', 'typed']);
  const echo = await r.wait('say', (x) => x.promptId === 'echo');
  assert.match(echo.clauses[0].text, /You said: hello there/);
  assert.equal(call.sendText('   '), false);
  assert.equal(call.dtmf('x'), false);
  await call.hangUp();
});

test('Hold, a person at the desk, live audio both ways, and back to the agent', async (t) => {
  const ears = h.fakeEars();
  const srv = await h.voiceServer({ createEars: ears.createEars, mouth: h.fakeMouth(), log: h.quietLog() });
  t.after(() => srv.close());

  const dr = recorder();
  const d0 = contexts.length;
  const desk = await CV.connect({ session: { wsUrl: srv.url(h.deskToken()) }, role: 'desk', lang: 'en', on: dr.on });
  const deskCtx = contexts[d0];
  await dr.wait('queue');

  const cr = recorder();
  const c0 = contexts.length;
  const call = await CV.connect({ session: { wsUrl: srv.url(h.customerToken()) }, role: 'customer', lang: 'en', on: cr.on });
  const ctx = contexts[c0];
  await waitFor(() => playingNow(ctx).length === 1, 3000, 'the greeting');
  finishPlaying(ctx);
  await waitFor(() => cr.of('caption').length === 2, 3000);
  finishPlaying(ctx);
  await cr.wait('state', (x) => x.value === 'listening');

  call.sendText('can I talk to a person');
  await cr.wait('state', (x) => x.value === 'holding');
  const hold = await cr.wait('hold', (x) => x.state === 'waiting');
  assert.equal(hold.position, 1);
  assert.ok(ctx.oscillators > 0, 'hold music is being made');
  // The music's timer stalls for five minutes (a sleeping phone) while the audio clock runs:
  // the missed bars are skipped, not all played at once when the timer comes back.
  const notesBefore = ctx.noteStarts.length;
  ctx.currentTime += 300;
  await sleep(300); // the scheduler runs every 250 ms
  const late = ctx.noteStarts.slice(notesBefore);
  assert.ok(late.length > 0 && late.length <= 24, `about one bar of notes after the stall, not 75 bars (${late.length})`);
  assert.ok(late.every((at) => at >= ctx.currentTime), 'no note is scheduled in the past');
  await waitFor(() => playingNow(ctx).length === 1, 3000, 'the handoff line, over the music');
  const handoffLine = playingNow(ctx)[0];

  const offer = await dr.wait('offer');
  assert.equal(offer.kind, 'wants_human');
  assert.equal(desk.accept(offer.ticketId), true);
  const connected = await dr.wait('connected');
  assert.equal(connected.ticketId, offer.ticketId);
  assert.equal(desk.onCall, true);
  await cr.wait('hold', (x) => x.state === 'connected');
  await cr.wait('state', (x) => x.value === 'with_person');
  assert.equal(handoffLine.stopped, true, 'the agent stops at once (clear) when the person joins');

  // Live audio both ways: each side's microphone frames are played by the other, 100 ms ahead.
  mic(deskCtx).frame(new Int16Array(960).fill(1000), 0);
  mic(ctx).frame(new Int16Array(960).fill(-1000), 0);
  await waitFor(() => call.stats().lineIn === 1 && desk.stats().lineIn === 1, 3000, 'a frame each way');
  const lineSource = ctx.sources.find((s) => s.buffer && s.buffer.sampleRate === 16000);
  assert.ok(lineSource, 'the person is played from 16 kHz audio');
  assert.ok(Math.abs(lineSource.startAt - (ctx.currentTime + 0.1)) < 1e-9, 'through a 100 ms jitter buffer');
  assert.equal(ears.made[0].frames.length >= 1, true, 'the caller is still transcribed for the desk');

  // The person ends; the caller is back with the agent.
  assert.equal(desk.end(), true);
  const ce = await dr.wait('callEnded');
  assert.equal(ce.reason, 'desk_ended');
  assert.equal(desk.onCall, false);
  await cr.wait('state', (x) => x.value === 'listening');
  mic(deskCtx).frame(new Int16Array(960), 960);
  await sleep(30);
  assert.equal(desk.stats().framesSent, 1, 'the desk sends nothing when not on a call');

  await call.hangUp();
  const off = await desk.hangUp();
  assert.equal(off.reason, 'offline');
  assert.equal(dr.of('error').length, 0, JSON.stringify(dr.of('error')));
});

test('When the agent ends the call, its last words finish playing before `ended`', async (t) => {
  const srv = await h.voiceServer({ createEars: h.fakeEars().createEars, mouth: h.fakeMouth(), log: h.quietLog() });
  t.after(() => srv.close());
  const r = recorder();
  const before = contexts.length;
  const call = await CV.connect({ session: { wsUrl: srv.url(h.customerToken()) }, on: r.on });
  const ctx = contexts[before];
  await waitFor(() => playingNow(ctx).length === 1, 3000, 'the greeting');
  finishPlaying(ctx);
  await waitFor(() => r.of('caption').length === 2);
  finishPlaying(ctx);
  call.sendText('bye');
  await r.wait('say', (x) => x.promptId === 'goodbye');
  await r.wait('state', (x) => x.value === 'ended');
  await waitFor(() => playingNow(ctx).length === 1, 3000, 'the goodbye playing');
  await sleep(100); // the socket has closed by now
  assert.equal(r.of('ended').length, 0, 'not ended while the goodbye plays');
  finishPlaying(ctx);
  const ended = await r.wait('ended');
  assert.equal(ended.reason, 'caller_done');
  assert.equal(ended.code, 1000);
  assert.equal(ctx.state, 'closed');
});

test('A bad token: connect rejects, one error, one ended, and everything is released', async (t) => {
  const srv = await h.voiceServer({ log: h.quietLog() });
  t.after(() => srv.close());
  const r = recorder();
  const before = contexts.length;
  await assert.rejects(
    CV.connect({ session: { wsUrl: srv.url('v1.bad.token') }, on: r.on }),
    (err) => err.code === 'bad_token',
  );
  await r.wait('ended');
  assert.deepEqual(r.of('error').map((x) => [x.code, x.fatal]), [['bad_token', true]]);
  assert.equal(r.of('ended')[0].reason, 'bad_token');
  assert.equal(tracks.at(-1).stopped, true);
  assert.equal(contexts[before].state, 'closed');
});

test('No session, or a session that fails: connect rejects and cleans up', async () => {
  const r = recorder();
  const before = contexts.length;
  await assert.rejects(
    CV.connect({
      session: async () => {
        throw new Error('the sign-in server is down');
      },
      on: r.on,
    }),
    (err) => err.code === 'session_failed' && /sign-in server is down/.test(err.message),
  );
  assert.equal(r.of('ended')[0].reason, 'session_failed');
  assert.equal(contexts[before].state, 'closed');
  await assert.rejects(CV.connect({ session: null }), (err) => err.code === 'no_session');
});

test('A refused microphone: the call goes on with typing, and the server is told not to listen', async (t) => {
  const srv = await h.voiceServer({ createEars: h.fakeEars().createEars, mouth: h.fakeMouth(), log: h.quietLog() });
  t.after(() => srv.close());
  micMode = 'denied';
  t.after(() => (micMode = 'ok'));
  const r = recorder();
  const call = await CV.connect({ session: { wsUrl: srv.url(h.customerToken()) }, on: r.on });
  const lane = await r.wait('lane');
  assert.deepEqual([lane.listen, lane.speak, lane.reason], ['client', 'server', 'unsupported_input']);
  assert.equal(call.microphone, false);
  const errs = r.of('error');
  assert.deepEqual(errs.map((x) => x.code), ['no_microphone'], 'the expected unsupported_input is not shown as an error');
  assert.match(errs[0].message, /refused/);
  await call.hangUp();
});

test('A desk replaced by another tab gets a clear `replaced` error and ends', async (t) => {
  const srv = await h.voiceServer({ log: h.quietLog() });
  t.after(() => srv.close());
  const r1 = recorder();
  const first = await CV.connect({ session: { wsUrl: srv.url(h.deskToken()) }, role: 'desk', on: r1.on });
  const r2 = recorder();
  const second = await CV.connect({ session: { wsUrl: srv.url(h.deskToken()) }, role: 'desk', on: r2.on });
  const ended = await r1.wait('ended');
  assert.equal(ended.reason, 'replaced');
  assert.deepEqual(r1.of('error').map((x) => [x.code, x.fatal]), [['replaced', true]]);
  assert.equal(first.ended, true);
  assert.equal(second.ended, false);
  await second.hangUp();
});

test('A second call from the same customer: the older device ends with `replaced` ("You called from another device"), the newer gets `resumed`', async (t) => {
  const { createCallConductorFactory } = require('../server/voice/call-conductor');
  const srv = await h.voiceServer({ createConductor: createCallConductorFactory(), mouth: null, log: h.quietLog() });
  t.after(() => srv.close());
  const sub = `cust-two-devices-${Date.now()}`;
  const r1 = recorder();
  const first = await CV.connect({ session: { wsUrl: srv.url(h.customerToken({ sub })) }, role: 'customer', on: r1.on });
  await r1.wait('say');
  const r2 = recorder();
  const second = await CV.connect({ session: { wsUrl: srv.url(h.customerToken({ sub })) }, role: 'customer', on: r2.on });
  const ended = await r1.wait('ended');
  assert.equal(ended.reason, 'replaced');
  const shown = r1.of('error').filter((x) => x.fatal);
  assert.deepEqual(shown.map((x) => [x.code, x.message]), [['call_replaced', 'You called from another device.']]);
  assert.equal(first.ended, true);
  assert.deepEqual(await r2.wait('resumed'), { type: 'resumed', from: 'other_device' });
  const said = await r2.wait('say', (m) => m.promptId === 'resume_plain');
  assert.equal(said.clauses.map((c) => c.text).join(' '), 'We got cut off. Shall we continue?');
  assert.equal(second.ended, false);
  await second.hangUp();
});

/** A bare voice server: says ready (pings every 30 ms) and answers the first `pongs` pings. */
async function bareVoiceServer(t, pongs = Infinity) {
  const http = require('node:http');
  const { WebSocketServer } = require('ws');
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  const seen = { pings: 0 };
  wss.on('connection', (ws) => {
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const m = JSON.parse(String(data));
      if (m.type === 'hello') ws.send(JSON.stringify({ type: 'ready', v: 1, sessionId: 'vs_x', role: 'customer', limits: { pingEveryMs: 30, maxAudioFrameBytes: 3208 } }));
      if (m.type === 'ping' && ++seen.pings <= pongs) ws.send(JSON.stringify({ type: 'pong' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const c of wss.clients) c.terminate();
    server.close();
  });
  return { wsUrl: `ws://127.0.0.1:${server.address().port}/v1/session`, seen };
}

test('A ping timer that fires minutes late (a hidden tab, a sleeping phone) does not drop a healthy line', async (t) => {
  const srv = await bareVoiceServer(t);
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  t.after(() => {
    Date.now = realNow;
  });
  const r = recorder();
  const call = await CV.connect({ session: { wsUrl: srv.wsUrl }, on: r.on, settings: { hangupTimeoutMs: 100 } }); // pongTimeoutMs: the default 20 s
  await sleep(100);
  offset += 60_000; // the next tick comes a minute after the last one, and after the last pong
  await sleep(150);
  offset += 5 * 60_000; // then five minutes asleep
  const before = srv.seen.pings;
  await sleep(150);
  assert.equal(call.ended, false, 'still connected');
  assert.ok(srv.seen.pings > before, 'still pinging, and answered');
  assert.deepEqual(r.of('error').filter((x) => x.code !== 'no_microphone'), []);
  await call.hangUp();
});

test('Pings follow ready.limits; a server that stops answering them is a lost connection', async (t) => {
  const srv = await bareVoiceServer(t, 3); // answers three pings, then goes quiet
  const pings = () => srv.seen.pings;
  const r = recorder();
  const call = await CV.connect({ session: { wsUrl: srv.wsUrl }, on: r.on, settings: { pongTimeoutMs: 150 } });
  const ended = await r.wait('ended', () => true, 3000);
  assert.ok(pings() > 3, `pinged on the server's beat (${pings()})`);
  assert.equal(ended.reason, 'connection_lost');
  assert.deepEqual(r.of('error').filter((x) => x.code !== 'no_microphone').map((x) => [x.code, x.fatal]), [['connection_lost', true]]);
  assert.equal(call.ended, true);
});

test('Background noise raises the bar to interrupt; a quiet room keeps the normal one', async (t) => {
  const d = CV.createBargeDetector();
  d.arm();
  // Steady noise at 0.08 interrupts at the normal bar, but not at a raised one (3 x 0.08).
  assert.ok(Array(40).fill(0.08).map((l) => d.update(l, 20)).includes('stop'));
  d.disarm();
  d.arm();
  assert.deepEqual(Array(40).fill(0.08).map((l) => d.update(l, 20, 0.24)).filter(Boolean), []);

  const ears = h.fakeEars();
  const srv = await h.voiceServer({ createEars: ears.createEars, mouth: h.fakeMouth(), log: h.quietLog() });
  t.after(() => srv.close());
  const before = contexts.length;
  const call = await CV.connect({ session: async () => ({ wsUrl: srv.url(h.customerToken()) }), on: recorder().on });
  const ctx = contexts[before];
  await waitFor(() => playingNow(ctx).length === 1, 3000, 'the greeting playing');
  finishPlaying(ctx);
  await waitFor(() => playingNow(ctx).length === 0, 3000, 'the greeting done');
  const m = mic(ctx);
  m.level(0.005, 200); // a quiet room
  assert.equal(call.bargeThreshold, 0.06);
  m.level(0.07, 1500); // a busy road, 30 s
  assert.ok(call.bargeThreshold > 0.15 && call.bargeThreshold <= 0.25, `raised: ${call.bargeThreshold}`);
  await call.hangUp();
});

test('The greeting plays to the end: loud speech over it never interrupts (gap 7)', async (t) => {
  const greeter = ({ emit }) => ({
    start: () => {
      emit({ type: 'state', value: 'speaking' });
      emit({ type: 'say', genId: 1, promptId: 'v1.greet', lang: 'en', lane: 'template', clauses: [{ clauseId: 0, text: "Hello, this is CarFix. What's the problem with your car?" }] });
    },
    onFinal: () => {},
    onPlayback: () => {},
    onSilence: () => {},
    end: () => {},
  });
  const srv = await h.voiceServer({ createEars: h.fakeEars().createEars, mouth: h.fakeMouth(), createConductor: greeter, log: h.quietLog() });
  t.after(() => srv.close());
  const r = recorder();
  const before = contexts.length;
  const call = await CV.connect({ session: async () => ({ wsUrl: srv.url(h.customerToken()) }), on: r.on });
  const ctx = contexts[before];
  await waitFor(() => playingNow(ctx).length === 1, 3000, 'the greeting playing');
  mic(ctx).level(0.4, 60); // 1.2 s of loud speech
  await sleep(50);
  assert.equal(r.of('interrupted').length, 0, 'not interrupted');
  assert.equal(playingNow(ctx).length, 1, 'still playing');
  await call.hangUp();
});
