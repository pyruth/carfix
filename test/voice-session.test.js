'use strict';

// The voice socket end to end: a real http.Server on a free port, Node's own
// WebSocket client, fake ears and mouth, and the stub (or a scripted) conductor.

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./voice-helpers');
const token = require('../server/voice/token');
const { createSarvamMouth } = require('../server/voice/session');

/** A conductor the test drives by hand: ctl.emit(action). */
function scripted({ onEnd } = {}) {
  const ctl = { emit: null, ended: [], silences: [], finals: [], playbacks: [], queue: [] };
  const create = (opts) => {
    ctl.emit = opts.emit;
    ctl.opts = opts;
    return {
      async start() {},
      onPartial() {},
      async onFinal(turn) {
        ctl.finals.push(turn);
      },
      onPlayback(p) {
        ctl.playbacks.push(p);
      },
      onSilence(level) {
        ctl.silences.push(level);
      },
      onQueue(evt) {
        ctl.queue.push(evt);
      },
      async end(reason) {
        ctl.ended.push(reason);
        if (onEnd) onEnd(ctl);
      },
    };
  };
  return { create, ctl };
}

/** A mouth whose answers the test releases one by one. */
function deferredMouth() {
  const pending = [];
  return {
    mimes: ['audio/mpeg'],
    pending,
    speak(req) {
      return new Promise((resolve) => pending.push({ req, resolve }));
    },
    release(text, size = 100) {
      const p = pending.find((x) => x.req.text === text);
      p.resolve({ audio: Buffer.alloc(size, 1), mime: 'audio/mpeg' });
    },
  };
}

const genOf = (bin) => bin.readUInt32LE(0);
const playedEnded = (c, say) => {
  for (const cl of say.clauses) {
    c.send({ type: 'played', genId: say.genId, clauseId: cl.clauseId, state: 'started', playedMs: 0 });
    c.send({ type: 'played', genId: say.genId, clauseId: cl.clauseId, state: 'ended', playedMs: 800 });
  }
};

test('A bad, expired or missing token is refused on upgrade', async () => {
  const srv = await h.voiceServer({ mouth: h.fakeMouth() });
  try {
    const bad = h.connect(srv.url('v1.abc.def'));
    assert.deepEqual(await bad.closed, { code: 4401, reason: 'bad_token' });
    assert.deepEqual(bad.all('error'), [{ type: 'error', code: 'bad_token', retry: false }]);

    const expired = token.mint({ role: 'customer', sub: 'x', lang: 'en' }, 1, { now: Date.now() - 10_000 });
    assert.deepEqual(await h.connect(srv.url(expired)).closed, { code: 4401, reason: 'token_expired' });

    assert.deepEqual(await h.connect(`${srv.base}/v1/session`).closed, { code: 4401, reason: 'bad_token' });

    // Tampered: a customer token turned into a desk token.
    const [v, payload, sig] = h.customerToken().split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const forged = Buffer.from(JSON.stringify({ ...claims, role: 'desk' })).toString('base64url');
    assert.equal((await h.connect(srv.url(`${v}.${forged}.${sig}`)).closed).code, 4401);

    // Any other path is not a voice socket.
    const other = h.connect(`${srv.base}/v2/session?token=${h.customerToken()}`);
    assert.equal((await other.closed).code, 1006);
    assert.equal(srv.gateway.sessions.size, 0);
  } finally {
    await srv.close();
  }
});

test('Hello gets ready, the lane, the greeting and its audio in chunks with the right header', async () => {
  const mouth = h.fakeMouth({ size: 40_000 });
  const srv = await h.voiceServer({ mouth, createEars: h.fakeEars().createEars });
  try {
    const c = await h.callIn(srv.url(h.customerToken()));
    const ready = await c.json('ready');
    assert.equal(ready.v, 1);
    assert.equal(ready.role, 'customer');
    assert.equal(ready.direction, 'inbound');
    assert.equal(ready.limits.maxAudioFrameBytes, 3208);
    assert.deepEqual(await c.json('lane'), { type: 'lane', value: 'cascade', reason: 'ok', listen: 'server', speak: 'server' });
    assert.deepEqual(await c.json('state'), { type: 'state', value: 'speaking' });

    const say = await c.json('say');
    assert.equal(say.genId, 1);
    assert.equal(say.promptId, 'greet');
    assert.equal(say.lane, 'template');
    assert.deepEqual(say.clauses.map((cl) => cl.clauseId), [0, 1]);
    assert.equal(say.cache, undefined); // the cache flag stays on the server

    const start = await c.json('audio_start', (m) => m.clauseId === 0);
    assert.deepEqual(start, { type: 'audio_start', genId: 1, clauseId: 0, mime: 'audio/mpeg', chunks: 3, bytes: 40_000 });
    const chunks = [await c.binary(), await c.binary(), await c.binary()];
    chunks.forEach((b, i) => {
      assert.equal(genOf(b), 1, 'genId u32');
      assert.equal(b.readUInt16LE(4), 0, 'clauseId u16');
      assert.equal(b.readUInt16LE(6), i, 'chunk u16');
    });
    assert.deepEqual(chunks.map((b) => b.length), [8 + 16_384, 8 + 16_384, 8 + 40_000 - 32_768]);
    assert.deepEqual(Buffer.concat(chunks.map((b) => b.subarray(8))), Buffer.alloc(40_000, 1));
    assert.deepEqual(await c.json('audio_end', (m) => m.clauseId === 0), { type: 'audio_end', genId: 1, clauseId: 0, chunks: 3, bytes: 40_000 });
    await c.json('audio_end', (m) => m.clauseId === 1);

    assert.deepEqual(mouth.calls[0], { text: 'Hello, this is CarFix, a test line.', lang: 'en', promptId: 'greet', cache: true });
    c.close();
  } finally {
    await srv.close();
  }
});

test('Typed text reaches the conductor and the reply comes back, with turn timing', async () => {
  const events = [];
  const srv = await h.voiceServer({ mouth: h.fakeMouth(), onCallEvent: (callId, e) => events.push({ callId, ...e }) });
  try {
    const c = await h.callIn(srv.url(h.customerToken()));
    const greet = await c.json('say');
    playedEnded(c, greet);
    await c.json('state', (m) => m.value === 'listening');

    c.send({ type: 'text', text: '  my brakes   squeak ' });
    assert.deepEqual(await c.json('final'), { type: 'final', text: 'my brakes squeak', lang: 'en', turnSeq: 1, source: 'typed' });
    await c.json('state', (m) => m.value === 'processing');
    const reply = await c.json('say', (m) => m.genId === 2);
    assert.equal(reply.promptId, 'echo');
    assert.equal(reply.lane, 'model');
    assert.equal(reply.clauses[0].text, 'You said: my brakes squeak.');
    await c.json('audio_end', (m) => m.genId === 2 && m.clauseId === 1);

    c.send({ type: 'played', genId: 2, clauseId: 0, state: 'started', playedMs: 0 });
    await h.until(() => events.some((e) => e.name === 'call.timing'));
    const timing = events.find((e) => e.name === 'call.timing');
    assert.equal(timing.data.turnSeq, 1);
    assert.equal(timing.data.at.lastVoice, null); // typed
    for (const span of ['conductorMs', 'firstAudioMs', 'deliveryMs', 'totalMs']) assert.equal(typeof timing.data.spans[span], 'number', span);
    assert.ok(events.some((e) => e.name === 'call.turn.final'));
    c.close();
  } finally {
    await srv.close();
  }
});

test('Binary audio reaches the ears, and pieces of speech merge into one turn', async () => {
  const ears = h.fakeEars();
  const srv = await h.voiceServer({ mouth: h.fakeMouth(), createEars: ears.createEars, options: { holds: { short: 30, long: 400 } } });
  try {
    const c = await h.callIn(srv.url(h.customerToken({ lang: 'kn' })));
    await c.json('say');
    assert.equal(ears.made[0].opts.lang, 'kn');

    c.sendBinary(h.upFrame(1));
    c.sendBinary(h.upFrame(2));
    c.sendBinary(h.upFrame(2)); // repeated: dropped
    c.sendBinary(Buffer.alloc(9)); // not a frame
    assert.equal((await c.json('error')).code, 'bad_frame');
    await h.until(() => ears.made[0].frames.length === 2);
    assert.equal(ears.made[0].frames[0].pcm.length, 640); // the header is not passed on
    assert.deepEqual(ears.made[0].frames[1].meta, { seq: 2, captureMs: 40 });

    const e = ears.made[0].opts;
    e.onSpeechStart();
    e.onPartial({ text: 'my engine', lang: 'en' });
    assert.deepEqual(await c.json('partial'), { type: 'partial', text: 'my engine', lang: 'en', turnSeq: 1 });
    e.onSpeechEnd();
    e.onFinal({ text: 'My engine is making noise and', lang: 'en' });
    assert.equal((await c.json('final')).text, 'My engine is making noise and');
    // A pause after "and": the next piece joins the same turn.
    e.onSpeechStart();
    e.onPartial({ text: 'the AC', lang: 'en' });
    assert.equal((await c.json('partial', (m) => m.text.includes('AC'))).text, 'My engine is making noise and the AC');
    e.onSpeechEnd();
    e.onFinal({ text: 'the AC too.', lang: 'en' });
    const final = await c.json('final', (m) => m.text.includes('AC'));
    assert.deepEqual(final, { type: 'final', text: 'My engine is making noise and the AC too.', lang: 'en', turnSeq: 1, source: 'stt' });

    const reply = await c.json('say', (m) => m.promptId === 'echo');
    assert.equal(reply.clauses[0].text, 'You said: My engine is making noise and the AC too.');
    assert.equal(c.all('say').filter((m) => m.promptId === 'echo').length, 1); // one turn, not two
    c.close();
    await h.until(() => ears.made[0].closed);
  } finally {
    await srv.close();
  }
});

test('After clear, or a newer genId, nothing of the older genId is sent', async () => {
  const mouth = deferredMouth();
  const { create, ctl } = scripted();
  const srv = await h.voiceServer({ mouth, createConductor: create });
  try {
    const c = await h.callIn(srv.url(h.customerToken()));
    await c.json('lane');
    const say = (genId, texts) => ctl.emit({ type: 'say', genId, promptId: 'p', lang: 'en', lane: 'model', clauses: texts.map((text, clauseId) => ({ clauseId, text })), cache: false });

    say(1, ['one', 'two']);
    await h.until(() => mouth.pending.length === 2); // the next clause is made while this one goes out
    mouth.release('one');
    await c.json('audio_end', (m) => m.genId === 1 && m.clauseId === 0);
    ctl.emit({ type: 'clear', genId: 1 });
    await c.json('clear', (m) => m.genId === 1);
    mouth.release('two'); // too late: must not be sent
    say(1, ['one again']); // an old genId: never sent
    say(2, ['three']);
    await h.until(() => mouth.pending.some((p) => p.req.text === 'three'));
    mouth.release('three');
    await c.json('audio_end', (m) => m.genId === 2);

    // A newer genId without a clear stops the older one too.
    say(3, ['four', 'five']);
    await h.until(() => mouth.pending.some((p) => p.req.text === 'five'));
    mouth.release('four');
    await c.json('audio_end', (m) => m.genId === 3 && m.clauseId === 0);
    say(4, ['six']);
    mouth.release('five');
    await h.until(() => mouth.pending.some((p) => p.req.text === 'six'));
    mouth.release('six');
    await c.json('audio_end', (m) => m.genId === 4);

    const order = c.items.map((it) => (it.json ? it.json : { type: 'bin', genId: genOf(it.binary), clauseId: it.binary.readUInt16LE(4) }));
    const clearAt = order.findIndex((m) => m.type === 'clear');
    const gen4At = order.findIndex((m) => m.type === 'say' && m.genId === 4);
    for (const m of order.slice(clearAt + 1)) assert.notEqual(m.genId, 1, `genId 1 after clear: ${JSON.stringify(m)}`);
    for (const m of order.slice(gen4At + 1)) assert.notEqual(m.genId, 3, `genId 3 after genId 4: ${JSON.stringify(m)}`);
    assert.equal(order.filter((m) => m.type === 'bin' && m.genId === 1).length, 1);
    assert.equal(order.filter((m) => m.type === 'say' && m.genId === 1).length, 1);
    c.close();
  } finally {
    await srv.close();
  }
});

test('barge_in stops the rest of that reply and tells the conductor', async () => {
  const mouth = deferredMouth();
  const { create, ctl } = scripted();
  const srv = await h.voiceServer({ mouth, createConductor: create });
  try {
    const c = await h.callIn(srv.url(h.customerToken()));
    await c.json('lane');
    ctl.emit({ type: 'say', genId: 1, promptId: 'p', lang: 'en', lane: 'model', clauses: [{ clauseId: 0, text: 'a' }, { clauseId: 1, text: 'b' }] });
    await h.until(() => mouth.pending.length === 2);
    mouth.release('a');
    await c.json('audio_end', (m) => m.clauseId === 0);
    c.send({ type: 'barge_in', genId: 1, clauseId: 0, playedMs: 420 });
    await h.until(() => ctl.playbacks.length === 1);
    assert.deepEqual(ctl.playbacks[0], { genId: 1, clauseId: 0, state: 'interrupted', playedMs: 420 });
    mouth.release('b');
    c.send({ type: 'ping' });
    await c.json('pong');
    assert.equal(c.all('audio_start').length, 1);
    c.close();
  } finally {
    await srv.close();
  }
});

test('ping gets pong, even before hello; bad messages get an error and the call goes on', async () => {
  const srv = await h.voiceServer({ mouth: h.fakeMouth() });
  try {
    const c = h.connect(srv.url(h.customerToken()));
    await c.opened;
    c.send({ type: 'ping' });
    assert.deepEqual(await c.json('pong'), { type: 'pong' });
    c.send({ type: 'text', text: 'too early' });
    assert.equal((await c.json('error')).code, 'hello_required');
    c.send({ type: 'hello', v: 1 });
    await c.json('say');
    c.ws.send('{not json');
    assert.equal((await c.json('error', (m) => m.code === 'bad_json')).retry, false);
    c.send({ type: 'accept', ticketId: 'x' });
    await c.json('error', (m) => m.code === 'wrong_role');
    c.send({ type: 'fly' });
    await c.json('error', (m) => m.code === 'unknown_type');
    c.send({ type: 'played', genId: -1, clauseId: 0, state: 'ended' });
    await c.json('error', (m) => m.code === 'bad_played');
    c.send({ type: 'text', text: 'still here' });
    await c.json('say', (m) => m.promptId === 'echo');
    c.close();
  } finally {
    await srv.close();
  }
});

test('Limits: no hello in time, a full server, and a message flood each close the socket with their own code', async () => {
  const srv = await h.voiceServer({ mouth: null, options: { helloTimeoutMs: 50, maxSessions: 1, maxMessagesPerWindow: 20 } });
  try {
    const silent = h.connect(srv.url(h.customerToken()));
    assert.deepEqual(await silent.closed, { code: 4408, reason: 'hello_timeout' });

    const first = await h.callIn(srv.url(h.customerToken()));
    await first.json('lane');
    const second = h.connect(srv.url(h.customerToken()));
    assert.deepEqual(await second.closed, { code: 1013, reason: 'server_busy' });
    assert.deepEqual(second.all('error'), [{ type: 'error', code: 'server_busy', retry: true }]);

    for (let i = 0; i < 30; i++) first.send({ type: 'ping' });
    assert.deepEqual(await first.closed, { code: 4429, reason: 'too_many_messages' });
  } finally {
    await srv.close();
  }
});

test('A wrong protocol version is refused', async () => {
  const srv = await h.voiceServer({ mouth: null });
  try {
    const c = await h.callIn(srv.url(h.customerToken()), { v: 2 });
    assert.equal((await c.json('error')).code, 'unsupported_version');
    assert.equal((await c.closed).code, 4426);
  } finally {
    await srv.close();
  }
});

test('Hang up ends the conductor and the call, and the token cannot start a second call', async () => {
  const { create, ctl } = scripted({ onEnd: (x) => x.emit({ type: 'ended', reason: 'caller_hung_up', caseRef: 'CF-1042' }) });
  const srv = await h.voiceServer({ mouth: null, createConductor: create });
  try {
    const tok = h.customerToken();
    const c = await h.callIn(srv.url(tok));
    await c.json('lane');
    // While the call is live, the same token cannot open a second socket.
    assert.deepEqual(await h.connect(srv.url(tok)).closed, { code: 4409, reason: 'session_in_use' });

    c.send({ type: 'hangup' });
    assert.deepEqual(await c.json('ended'), { type: 'ended', reason: 'caller_hung_up', caseRef: 'CF-1042' });
    assert.equal((await c.closed).code, 1000);
    assert.deepEqual(ctl.ended, ['hangup']);
    await h.until(() => srv.gateway.sessions.size === 0);
    assert.deepEqual(await h.connect(srv.url(tok)).closed, { code: 4410, reason: 'session_ended' });
  } finally {
    await srv.close();
  }
});

test('A dropped socket ends the conductor as connection_lost; a clean close as hangup', async () => {
  const { create, ctl } = scripted();
  const srv = await h.voiceServer({ mouth: null, createConductor: create });
  try {
    const a = await h.callIn(srv.url(h.customerToken()));
    await a.json('lane');
    a.close(4000);
    await h.until(() => ctl.ended.length === 1);
    assert.deepEqual(ctl.ended, ['connection_lost']);
    const b = await h.callIn(srv.url(h.customerToken()));
    await b.json('lane');
    b.close(1000);
    await h.until(() => ctl.ended.length === 2);
    assert.equal(ctl.ended[1], 'hangup');
  } finally {
    await srv.close();
  }
});

test('Without text to speech the client speaks; without ears it types; it is told which', async () => {
  const noMouth = await h.voiceServer({ mouth: null, createEars: h.fakeEars().createEars });
  try {
    const c = await h.callIn(noMouth.url(h.customerToken()));
    assert.deepEqual(await c.json('lane'), { type: 'lane', value: 'browser-voice', reason: 'no_tts', listen: 'server', speak: 'client' });
    const greet = await c.json('say');
    assert.equal(greet.clauses.length, 2);
    c.send({ type: 'text', text: 'hello' });
    await c.json('say', (m) => m.promptId === 'echo');
    assert.equal(c.all('audio_start').length + c.all('audio_end').length + c.binaries().length, 0);
    c.close();
  } finally {
    await noMouth.close();
  }

  const noEars = await h.voiceServer({ mouth: h.fakeMouth() });
  try {
    const c = await h.callIn(noEars.url(h.customerToken()));
    assert.deepEqual(await c.json('lane'), { type: 'lane', value: 'typing', reason: 'no_stt', listen: 'client', speak: 'server' });
    const d = await h.callIn(noEars.url(h.customerToken()), { out: ['audio/ogg'] });
    assert.deepEqual(await d.json('lane'), { type: 'lane', value: 'browser-voice', reason: 'client_cannot_play', listen: 'client', speak: 'client' });
    const e = await h.callIn(noEars.url(h.customerToken()), { in: 'opus/48000' });
    await e.json('say');
    assert.deepEqual(e.items.slice(0, 3).map((it) => it.json.type), ['ready', 'lane', 'error']);
    assert.equal(e.all('lane')[0].reason, 'unsupported_input');
    assert.equal(e.all('error')[0].code, 'unsupported_input');
    c.close();
    d.close();
    e.close();
  } finally {
    await noEars.close();
  }
});

test('Text-to-speech failures: that clause falls back, then the call moves to the browser voice', async () => {
  let calls = 0;
  const failing = { mimes: ['audio/mpeg'], speak: async () => (calls++, Promise.reject(new Error('provider down'))) };
  const srv = await h.voiceServer({ mouth: failing });
  try {
    const c = await h.callIn(srv.url(h.customerToken()));
    await c.json('lane');
    assert.deepEqual(await c.json('audio_end', (m) => m.clauseId === 0), { type: 'audio_end', genId: 1, clauseId: 0, chunks: 0, bytes: 0, failed: true });
    await c.json('audio_end', (m) => m.clauseId === 1);
    assert.equal((await c.json('error')).code, 'tts_failed');
    assert.deepEqual(await c.json('lane', (m) => m.reason === 'tts_failed'), { type: 'lane', value: 'browser-voice', reason: 'tts_failed', listen: 'client', speak: 'client' });
    c.send({ type: 'text', text: 'hello' });
    await c.json('say', (m) => m.promptId === 'echo');
    c.send({ type: 'ping' });
    await c.json('pong');
    assert.equal(calls, 2); // no more tries after the switch
    assert.equal(c.all('audio_end').length, 2);
    c.close();
  } finally {
    await srv.close();
  }

  // A mouth that answers null is unavailable: switch at once.
  const gone = await h.voiceServer({ mouth: { speak: async () => null } });
  try {
    const c = await h.callIn(gone.url(h.customerToken()));
    await c.json('lane');
    assert.equal((await c.json('error')).code, 'tts_unavailable');
    await c.json('lane', (m) => m.value === 'browser-voice');
    c.close();
  } finally {
    await gone.close();
  }
});

test('Silence: levels 1, 2, 3 after the agent finished, and the stub ends the call', async () => {
  const srv = await h.voiceServer({ mouth: null, options: { silenceMs: [60, 130, 210] } });
  try {
    const c = await h.callIn(srv.url(h.customerToken()));
    const greet = await c.json('say');
    await h.sleep(100);
    assert.equal(c.all('say').length, 1); // no silence count while the greeting plays
    playedEnded(c, greet);
    const s1 = await c.json('say', (m) => m.promptId === 'silence_1');
    playedEnded(c, s1);
    const s2 = await c.json('say', (m) => m.promptId === 'silence_2');
    // The caller speaks (types): the count starts again from level 1.
    c.send({ type: 'text', text: 'sorry, I am here' });
    const echo = await c.json('say', (m) => m.promptId === 'echo');
    playedEnded(c, s2);
    playedEnded(c, echo);
    const again = await c.json('say', (m) => m.promptId === 'silence_1');
    playedEnded(c, again);
    playedEnded(c, await c.json('say', (m) => m.promptId === 'silence_2'));
    await c.json('say', (m) => m.promptId === 'silence_3');
    assert.equal((await c.json('ended')).reason, 'silence');
  } finally {
    await srv.close();
  }
});

test('No microphone frames is a line problem, not silence', async () => {
  const { create, ctl } = scripted();
  const srv = await h.voiceServer({ mouth: null, createConductor: create, createEars: h.fakeEars().createEars, options: { silenceMs: [40, 80, 120], mediaGapMs: 20 } });
  try {
    const c = await h.callIn(srv.url(h.customerToken()));
    await c.json('lane');
    assert.deepEqual(await c.json('error'), { type: 'error', code: 'no_audio', retry: true });
    assert.deepEqual(ctl.silences, []);
    c.close();
  } finally {
    await srv.close();
  }
});

test('The desk: handoff, queue and offer, accept, audio both ways with a live transcript, end', async () => {
  const ears = h.fakeEars();
  const srv = await h.voiceServer({ mouth: h.fakeMouth(), createEars: ears.createEars });
  try {
    const desk = h.connect(srv.url(h.deskToken()));
    await desk.opened;
    desk.send({ type: 'hello', v: 1, client: 'web' });
    assert.equal((await desk.json('ready')).deskUser, 'desk-asha');
    assert.deepEqual((await desk.json('queue')).tickets, []);

    const c = await h.callIn(srv.url(h.customerToken()));
    await c.json('say');
    c.send({ type: 'text', text: 'I want to talk to a person' });
    await c.json('say', (m) => m.promptId === 'handoff');
    await c.json('state', (m) => m.value === 'holding');
    assert.deepEqual(await c.json('hold'), { type: 'hold', state: 'waiting', position: 1 });

    const queued = await desk.json('queue', (m) => m.tickets.length === 1);
    assert.equal(queued.tickets[0].kind, 'wants_human');
    assert.equal(queued.tickets[0].urgent, false);
    assert.equal(queued.tickets[0].state, 'waiting');
    assert.equal(queued.tickets[0].position, 1);
    const offer = await desk.json('offer');
    assert.equal(offer.ticketId, queued.tickets[0].ticketId);
    assert.equal(offer.packet.triggerPhrase, 'I want to talk to a person');

    desk.send({ type: 'accept', ticketId: offer.ticketId });
    const connected = await desk.json('connected');
    assert.equal(connected.ticketId, offer.ticketId);
    assert.equal(connected.callId, srv.gateway.queue.get(offer.ticketId).callId);
    assert.deepEqual(await c.json('hold', (m) => m.state === 'connected'), { type: 'hold', state: 'connected', position: null });
    await c.json('state', (m) => m.value === 'with_person');

    // Caller to desk, unchanged; speech to text still hears the caller.
    const fromCaller = h.upFrame(10, 160, 5);
    c.sendBinary(fromCaller);
    assert.deepEqual(await desk.binary(), fromCaller);
    await h.until(() => ears.made[0].frames.some((f) => f.meta.seq === 10));
    // Desk to caller, unchanged.
    const fromDesk = h.upFrame(500, 160, 9);
    desk.sendBinary(fromDesk);
    assert.deepEqual(await c.binary((b) => genOf(b) === 500), fromDesk);
    // The desk sees the live transcript.
    ears.made[0].opts.onPartial({ text: 'hello madam', lang: 'en' });
    assert.deepEqual(await desk.json('partial'), { type: 'partial', text: 'hello madam', lang: 'en', turnSeq: 2, ticketId: offer.ticketId });

    desk.send({ type: 'end', ticketId: offer.ticketId });
    assert.deepEqual(await desk.json('call_ended'), { type: 'call_ended', ticketId: offer.ticketId, reason: 'desk_ended' });
    await c.json('state', (m) => m.value === 'listening');
    await c.json('say', (m) => m.promptId === 'after_person');
    assert.equal(srv.gateway.queue.get(offer.ticketId).state, 'ended');

    // While the person was on, the only binary frames the caller got were the desk's.
    const order = c.items.map((it) => (it.json ? it.json.type + (it.json.value ? `:${it.json.value}` : '') : 'bin'));
    const on = order.indexOf('state:with_person');
    const off = order.indexOf('state:listening', on);
    const during = c.items.slice(on + 1, off).filter((it) => it.binary);
    assert.deepEqual(during.map((it) => genOf(it.binary)), [500]);

    // The line is closed now: desk frames no longer reach the caller.
    desk.sendBinary(h.upFrame(501));
    c.send({ type: 'ping' });
    await c.json('pong');
    desk.send({ type: 'ping' });
    await desk.json('pong');
    assert.equal(c.binaries().filter((b) => genOf(b) === 501).length, 0);
    c.close();
    desk.close();
  } finally {
    await srv.close();
  }
});

test('No desk online (a dialogue that queues anyway): no music, then "we\'ll call you back", the end, and a callback ticket', async () => {
  const srv = await h.voiceServer({ mouth: h.fakeMouth() });
  try {
    const c = await h.callIn(srv.url(h.customerToken()));
    await c.json('say');
    c.send({ type: 'text', text: 'connect me to a person' });
    await c.json('state', (m) => m.value === 'holding');
    assert.deepEqual(await c.json('hold'), { type: 'hold', state: 'callback_offered', position: 1 });
    const line = await c.json('say', (m) => m.promptId === 'callback_later+goodbye');
    assert.match(line.clauses.map((cl) => cl.text).join(' '), /call you back on this number as soon as someone is free\. .*Goodbye/);
    assert.equal((await c.json('ended')).reason, 'callback');
    assert.equal(srv.gateway.queue.list()[0].state, 'callback');
    assert.equal(c.all('hold').filter((m) => m.state === 'waiting').length, 0);
    assert.equal(c.all('say').filter((m) => /callback_offer|\?/.test(m.promptId + m.clauses.map((cl) => cl.text).join(' '))).length, 0, 'no question');

    // No number for the caller: nothing is promised, and the desk sees a missed call.
    const anon = await h.callIn(srv.url(h.customerToken({ phone: null })));
    await anon.json('say');
    anon.send({ type: 'text', text: 'connect me to a person' });
    await anon.json('say', (m) => m.promptId === 'no_desk_sorry+goodbye');
    assert.equal((await anon.json('ended')).reason, 'no_desk');
    assert.equal(srv.gateway.queue.list().find((t) => t.callId === anon.all('ready')[0].callId).state, 'missed');
  } finally {
    await srv.close();
  }
});

test('A desk that drops mid-call puts the caller back on hold; a caller who leaves while waiting is missed', async () => {
  const srv = await h.voiceServer({ mouth: null });
  try {
    // A second desk user stays signed in, so the caller is not sent away with a callback.
    const other = h.connect(srv.url(h.deskToken({ sub: 'desk-ravi' })));
    await other.opened;
    other.send({ type: 'hello', v: 1 });
    await other.json('ready');
    const desk = h.connect(srv.url(h.deskToken()));
    await desk.opened;
    desk.send({ type: 'hello', v: 1 });
    await desk.json('ready');
    const c = await h.callIn(srv.url(h.customerToken()));
    c.send({ type: 'text', text: 'a person please' });
    const offer = await desk.json('offer');
    await other.json('offer'); // both free desks are offered the head of the queue
    desk.send({ type: 'accept', ticketId: offer.ticketId });
    await c.json('state', (m) => m.value === 'with_person');
    desk.close(4000); // the desk laptop drops off
    await c.json('state', (m) => m.value === 'holding');
    await c.json('hold', (m) => m.state === 'waiting');

    // The other desk sees the caller back at the front; the caller hangs up.
    const desk2 = other;
    const again = await desk2.json('offer', (m) => m.ticketId === offer.ticketId);
    assert.equal(again.ticketId, offer.ticketId);
    assert.equal(c.all('hold').filter((m) => m.state === 'callback_offered').length, 0);
    c.send({ type: 'hangup' });
    const missed = await desk2.json('queue', (m) => m.tickets[0] && m.tickets[0].state === 'missed');
    assert.equal(missed.tickets[0].ticketId, offer.ticketId);
    desk2.send({ type: 'accept', ticketId: offer.ticketId });
    assert.equal((await desk2.json('error')).code, 'caller_gone');
    desk2.close();
  } finally {
    await srv.close();
  }
});

test('The gateway\'s own queue takes its hold timings from CARFIX_HOLD_MAX_MIN and CARFIX_HOLD_TICK_SEC', async () => {
  const before = { max: process.env.CARFIX_HOLD_MAX_MIN, tick: process.env.CARFIX_HOLD_TICK_SEC };
  try {
    delete process.env.CARFIX_HOLD_MAX_MIN;
    delete process.env.CARFIX_HOLD_TICK_SEC;
    const plain = await h.voiceServer({ mouth: null });
    assert.deepEqual(plain.gateway.queue.timings, { waitingTickMs: 20_000, callbackAfterMs: 20 * 60_000 });
    await plain.close();
    process.env.CARFIX_HOLD_MAX_MIN = '3';
    process.env.CARFIX_HOLD_TICK_SEC = '10';
    const set = await h.voiceServer({ mouth: null });
    assert.deepEqual(set.gateway.queue.timings, { waitingTickMs: 10_000, callbackAfterMs: 3 * 60_000 });
    await set.close();
  } finally {
    for (const [name, value] of [['CARFIX_HOLD_MAX_MIN', before.max], ['CARFIX_HOLD_TICK_SEC', before.tick]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('Server listening stops at the per-call cap: the ears close once, the lane changes, typed turns still work', async () => {
  const ears = h.fakeEars();
  let closes = 0;
  const createEars = (opts) => {
    const e = ears.createEars(opts);
    const close = e.close;
    e.close = () => {
      closes += 1;
      close();
    };
    return e;
  };
  const srv = await h.voiceServer({ mouth: h.fakeMouth(), createEars, options: { maxListenSec: 0.05 } }); // 50 ms
  try {
    const c = await h.callIn(srv.url(h.customerToken()));
    assert.equal((await c.json('lane')).listen, 'server');
    await c.json('say');
    c.sendBinary(h.upFrame(1)); // 20 ms each
    c.sendBinary(h.upFrame(2));
    await h.until(() => ears.made[0].frames.length === 2);
    assert.equal(c.all('lane').length, 1);
    c.sendBinary(h.upFrame(3)); // 60 ms: over the cap
    assert.deepEqual(await c.json('lane', (m) => m.reason === 'call_limit'), { type: 'lane', value: 'typing', reason: 'call_limit', listen: 'client', speak: 'server' });
    for (let seq = 4; seq < 10; seq++) c.sendBinary(h.upFrame(seq));
    c.send({ type: 'text', text: 'my brakes squeak' });
    const reply = await c.json('say', (m) => m.promptId === 'echo');
    assert.equal(reply.clauses[0].text, 'You said: my brakes squeak.');
    assert.equal(ears.made[0].frames.length, 3, 'nothing more reaches the paid ears');
    assert.equal(ears.made[0].closed, true);
    assert.equal(closes, 1);
    assert.equal(c.all('lane').filter((m) => m.reason === 'call_limit').length, 1);
    assert.equal(c.all('ended').length, 0, 'the call goes on');
    c.close();
  } finally {
    await srv.close();
  }
});

test('The listening cap on hold keeps the caller in the queue; the default cap is call.js\'s MAX_LISTEN_SEC', async () => {
  const ears = h.fakeEars();
  const srv = await h.voiceServer({ mouth: null, createEars: ears.createEars, options: { maxListenSec: 0.03 } });
  try {
    const desk = h.connect(srv.url(h.deskToken()));
    await desk.opened;
    desk.send({ type: 'hello', v: 1 });
    await desk.json('ready');
    const c = await h.callIn(srv.url(h.customerToken()));
    const { callId } = await c.json('ready');
    c.send({ type: 'text', text: 'a person please' });
    await c.json('hold', (m) => m.state === 'waiting');
    for (let seq = 1; seq <= 4; seq++) c.sendBinary(h.upFrame(seq));
    await c.json('lane', (m) => m.reason === 'call_limit');
    c.send({ type: 'ping' });
    await c.json('pong');
    assert.equal(srv.gateway.queue.list().find((t) => t.callId === callId).state, 'waiting');
    assert.equal(c.all('ended').length, 0);
    assert.equal(c.all('state').at(-1).value, 'holding');
    // The desk can still take the call, and the live line still carries the caller's voice.
    const offer = await desk.json('offer');
    desk.send({ type: 'accept', ticketId: offer.ticketId });
    await desk.json('connected');
    c.sendBinary(h.upFrame(50));
    assert.equal(genOf(await desk.binary()), 50);
    c.close();
    desk.close();
  } finally {
    await srv.close();
  }
  const plain = await h.voiceServer({ mouth: null });
  try {
    assert.equal(plain.gateway.options.maxListenSec, require('../server/call').MAX_LISTEN_SEC);
  } finally {
    await plain.close();
  }
});

test('Ears that report the credit used up mark the budget for the day and stop listening', async () => {
  const marked = [];
  const ears = h.fakeEars();
  const srv = await h.voiceServer({ mouth: null, createEars: ears.createEars, budget: { markSarvamUsedUp: () => marked.push('used up') } });
  try {
    const c = await h.callIn(srv.url(h.customerToken()));
    await c.json('lane');
    ears.made[0].opts.onError(Object.assign(new Error('a passing glitch'), { fatal: false }));
    assert.equal((await c.json('error')).code, 'stt_error');
    assert.deepEqual(marked, []);
    ears.made[0].opts.onError(Object.assign(new Error('402 credit'), { fatal: true, creditUsedUp: true }));
    assert.deepEqual(await c.json('error', (m) => m.code === 'stt_unavailable'), { type: 'error', code: 'stt_unavailable', retry: false });
    assert.equal((await c.json('lane', (m) => m.reason === 'credits_used')).listen, 'client');
    assert.deepEqual(marked, ['used up']);
    assert.equal(ears.made[0].closed, true);
    c.close();
  } finally {
    await srv.close();
  }

  // By default the real budget module is marked.
  const budget = require('../server/budget');
  const original = budget.markSarvamUsedUp;
  let calls = 0;
  budget.markSarvamUsedUp = () => {
    calls += 1;
  };
  const real = await h.voiceServer({ mouth: null, createEars: ears.createEars });
  try {
    const c = await h.callIn(real.url(h.customerToken()));
    await c.json('lane');
    ears.made.at(-1).opts.onError(Object.assign(new Error('402'), { fatal: true, creditUsedUp: true }));
    await c.json('lane', (m) => m.reason === 'credits_used');
    assert.equal(calls, 1);
    // A plain fatal error does not.
    const d = await h.callIn(real.url(h.customerToken()));
    await d.json('lane');
    ears.made.at(-1).opts.onError(Object.assign(new Error('socket closed'), { fatal: true }));
    await d.json('lane', (m) => m.reason === 'stt_failed');
    assert.equal(calls, 1);
    c.close();
    d.close();
  } finally {
    budget.markSarvamUsedUp = original;
    await real.close();
  }
});

test('The caller hanging up during the call tells the desk', async () => {
  const srv = await h.voiceServer({ mouth: null });
  try {
    const desk = h.connect(srv.url(h.deskToken()));
    await desk.opened;
    desk.send({ type: 'hello', v: 1 });
    const c = await h.callIn(srv.url(h.customerToken()));
    c.send({ type: 'text', text: 'a human please' });
    const offer = await desk.json('offer');
    desk.send({ type: 'accept', ticketId: offer.ticketId });
    await desk.json('connected');
    c.send({ type: 'hangup' });
    assert.deepEqual(await desk.json('call_ended'), { type: 'call_ended', ticketId: offer.ticketId, reason: 'caller_left' });
    assert.equal(srv.gateway.queue.get(offer.ticketId).state, 'ended');
    desk.close();
  } finally {
    await srv.close();
  }
});

test('A conductor that says "You\'re connected" after an await is heard before the live line opens', async () => {
  // Like the dialogue engine: onQueue awaits the app before it speaks.
  const { create, ctl } = scripted();
  const withLine = (opts) => {
    const c = create(opts);
    c.onQueue = async (evt) => {
      ctl.queue.push(evt);
      if (evt.type !== 'connected') return;
      await h.sleep(30);
      ctl.emit({ type: 'say', genId: 9, promptId: 'connected', lang: 'en', lane: 'template', clauses: [{ clauseId: 0, text: "You're connected." }], cache: true });
      ctl.emit({ type: 'state', value: 'with_person' });
    };
    return c;
  };
  const srv = await h.voiceServer({ mouth: h.fakeMouth(), createConductor: withLine });
  try {
    const d = h.connect(srv.url(h.deskToken()));
    await d.opened;
    d.send({ type: 'hello', v: 1 });
    const c = await h.callIn(srv.url(h.customerToken()));
    await c.json('lane');
    ctl.emit({ type: 'say', genId: 1, promptId: 'to_person', lang: 'en', lane: 'template', clauses: [{ clauseId: 0, text: 'Connecting you.' }] });
    ctl.emit({ type: 'handoff', ticket: { ticketId: 'app-t1', kind: 'wants_human', urgent: false, lang: 'en', packet: { n: 1 } } });
    const offer = await d.json('offer');
    d.send({ type: 'accept', ticketId: offer.ticketId });
    await d.json('connected');
    await c.json('state', (m) => m.value === 'with_person');
    const order = c.items.map((it) => (it.json ? `${it.json.type}:${it.json.genId ?? it.json.value ?? it.json.state ?? ''}` : `bin:${genOf(it.binary)}`));
    const at = (x) => order.indexOf(x);
    assert.ok(at('hold:connected') < at('say:9'), order.join(' '));
    assert.ok(at('say:9') < at('bin:9') && at('bin:9') < at('audio_end:9'), order.join(' '));
    assert.ok(at('audio_end:9') < at('state:with_person'), order.join(' '));
    // A say after the line is open is dropped: the person has the floor.
    ctl.emit({ type: 'say', genId: 10, promptId: 'x', lang: 'en', clauses: [{ clauseId: 0, text: 'Not now.' }] });
    c.send({ type: 'ping' });
    await c.json('pong');
    assert.equal(c.all('say').filter((m) => m.genId === 10).length, 0);
    c.close();
    d.close();
  } finally {
    await srv.close();
  }
});

test('A second handoff for the same call updates its ticket: urgent moves it to the front', async () => {
  const conductors = [];
  const make = (opts) => {
    const s = scripted();
    conductors.push(s.ctl);
    return s.create(opts);
  };
  const srv = await h.voiceServer({ mouth: null, createConductor: make });
  try {
    const d = h.connect(srv.url(h.deskToken()));
    await d.opened;
    d.send({ type: 'hello', v: 1 });
    await d.json('ready');
    const a = await h.callIn(srv.url(h.customerToken()));
    await a.json('lane');
    const b = await h.callIn(srv.url(h.customerToken()));
    await b.json('lane');
    const ticket = (urgent) => ({ type: 'handoff', ticket: { ticketId: 'app-same', kind: urgent ? 'emergency' : 'wants_human', urgent, lang: 'en', packet: { urgent } } });
    conductors[0].emit(ticket(false));
    conductors[1].emit(ticket(false));
    assert.equal((await b.json('hold')).position, 2);
    conductors[1].emit(ticket(true));
    assert.deepEqual(await b.json('hold', (m) => m.position === 1), { type: 'hold', state: 'waiting', position: 1 });
    assert.equal((await a.json('hold', (m) => m.position === 2)).state, 'waiting');
    const queue = await d.json('queue', (m) => m.tickets[0] && m.tickets[0].urgent);
    assert.equal(queue.tickets.length, 2);
    assert.equal(queue.tickets[0].kind, 'emergency');
    const offer = await d.json('offer', (m) => m.urgent);
    assert.deepEqual(offer.packet, { urgent: true });
    a.close();
    b.close();
    d.close();
  } finally {
    await srv.close();
  }
});

test('The conductor can turn the server voice and ears off for the call, never on', async () => {
  const ears = h.fakeEars();
  const { create, ctl } = scripted();
  const srv = await h.voiceServer({ mouth: h.fakeMouth(), createEars: ears.createEars, createConductor: create });
  try {
    const c = await h.callIn(srv.url(h.customerToken()));
    assert.equal((await c.json('lane')).value, 'cascade');
    ctl.emit({ type: 'lane', value: 'browser-voice', reason: 'daily_limit', listen: 'client', speak: 'client' });
    assert.deepEqual(await c.json('lane', (m) => m.reason === 'daily_limit'), { type: 'lane', value: 'browser-voice', reason: 'daily_limit', listen: 'client', speak: 'client' });
    assert.equal(ears.made[0].closed, true);
    ctl.emit({ type: 'lane', value: 'cascade', reason: 'rules_only' });
    assert.equal((await c.json('lane', (m) => m.reason === 'rules_only')).value, 'browser-voice'); // not back on
    ctl.emit({ type: 'say', genId: 1, promptId: 'p', lang: 'en', clauses: [{ clauseId: 0, text: 'Hello.' }] });
    await c.json('say');
    c.send({ type: 'ping' });
    await c.json('pong');
    assert.equal(c.all('audio_start').length, 0);
    c.close();
  } finally {
    await srv.close();
  }
});

test('Default ears: none without a Sarvam key or without ears-sarvam.js; a broken file is reported, not fatal', () => {
  const { defaultEars } = require('../server/voice/session');
  const log = h.quietLog();
  assert.equal(defaultEars(log, { enabled: false })({}), null);
  const missing = Object.assign(new Error("Cannot find module './ears-sarvam'"), { code: 'MODULE_NOT_FOUND' });
  assert.equal(defaultEars(log, { enabled: true, load: () => { throw missing; } })({}), null);
  assert.equal(log.lines.length, 0, 'a missing file is not an error');
  assert.equal(defaultEars(log, { enabled: true, load: () => { throw new SyntaxError('Unexpected token'); } })({}), null);
  assert.match(log.lines[0], /did not load/);
  const ears = { push() {}, close() {} };
  assert.equal(defaultEars(log, { enabled: true, load: () => ({ createEars: () => ears }) })({}), ears);
  assert.equal(defaultEars(log, { enabled: true, load: () => ({}) })({}), null);
});

test('The Sarvam mouth caches cacheable lines, within a size cap, and stops when the credit is used up', async () => {
  let made = 0;
  let usedUp = false;
  const mouth = createSarvamMouth({
    synthesize: async (text) => {
      made += 1;
      if (text === 'boom') throw Object.assign(new Error('402'), { creditUsedUp: true });
      return { data: Buffer.alloc(20), mime: 'audio/mpeg' };
    },
    available: () => !usedUp,
    onUsedUp: () => {
      usedUp = true;
    },
    maxCacheBytes: 160, // room for 8 clips of 20 bytes
  });
  assert.equal(mouth.available(), true);
  const a = await mouth.speak({ text: 'hello', lang: 'en', cache: true });
  assert.equal(a.mime, 'audio/mpeg');
  await mouth.speak({ text: 'hello', lang: 'en', cache: true });
  assert.equal(made, 1); // from the cache
  await mouth.speak({ text: 'hello', lang: 'kn', cache: true });
  await mouth.speak({ text: 'dynamic', lang: 'en', cache: false });
  await mouth.speak({ text: 'dynamic', lang: 'en', cache: false });
  assert.equal(made, 4); // another language, and uncached lines, are made again
  for (const word of ['one', 'two', 'three', 'four', 'five', 'six', 'seven']) await mouth.speak({ text: word, lang: 'en', cache: true });
  assert.equal(mouth.cachedBytes, 160);
  await mouth.speak({ text: 'hello', lang: 'kn', cache: true }); // used again: now the most recent
  assert.equal(made, 11);
  await mouth.speak({ text: 'eight', lang: 'en', cache: true }); // full: the least recently used goes
  assert.equal(mouth.cachedBytes, 160);
  await mouth.speak({ text: 'hello', lang: 'kn', cache: true });
  assert.equal(made, 12); // kept
  await mouth.speak({ text: 'hello', lang: 'en', cache: true });
  assert.equal(made, 13); // evicted, so made again
  assert.equal(await mouth.speak({ text: 'boom', lang: 'en' }), null);
  assert.equal(usedUp, true);
  assert.equal(mouth.available(), false);
  assert.equal(await mouth.speak({ text: 'new line', lang: 'en' }), null);
});

test('Speed settings: today\'s values by default; nonsense is refused and the default kept', () => {
  const { speedSettings, SPEED_DEFAULTS } = require('../server/voice/session');
  const log = h.quietLog();
  assert.deepEqual(speedSettings({}, log), SPEED_DEFAULTS);
  assert.deepEqual(
    { ...speedSettings({ CARFIX_STT_SILENCE_MS: '300', CARFIX_TURN_HOLD_SHORT_MS: '0', CARFIX_TURN_HOLD_LONG_MS: '900', CARFIX_TURN_FAST_ANSWERS: 'true', CARFIX_TTS_WARMUP: '1', CARFIX_TTS_WARMUP_LANGS: 'ta, en,fr,ta' }, log) },
    { ...SPEED_DEFAULTS, sttSilenceMs: 300, holdShortMs: 0, holdLongMs: 900, fastAnswers: true, ttsWarmup: true, warmupLangs: ['ta', 'en'] },
  );
  assert.equal(log.lines.length, 0);
  const bad = speedSettings({ CARFIX_STT_SILENCE_MS: 'fast', CARFIX_TURN_HOLD_SHORT_MS: '-5', CARFIX_TURN_HOLD_LONG_MS: '2.5', CARFIX_TURN_FAST_ANSWERS: 'maybe', CARFIX_TTS_WARMUP_LANGS: 'fr' }, log);
  assert.deepEqual(bad, SPEED_DEFAULTS);
  assert.equal(log.lines.length, 4);
  assert.equal(speedSettings({ CARFIX_STT_SILENCE_MS: '50' }, log).sttSilenceMs, 500, 'below the range');
  const longBelowShort = speedSettings({ CARFIX_TURN_HOLD_SHORT_MS: '600', CARFIX_TURN_HOLD_LONG_MS: '400' }, log);
  assert.equal(longBelowShort.holdLongMs, 600);
});

test('The settings reach the ears (silence) and the turn merger (holds, fast answers)', async () => {
  const ears = h.fakeEars();
  const { SPEED_DEFAULTS } = require('../server/voice/session');
  const speed = { ...SPEED_DEFAULTS, sttSilenceMs: 250, holdShortMs: 0, holdLongMs: 2000, fastAnswers: true };
  const srv = await h.voiceServer({ mouth: null, createEars: ears.createEars, speed });
  try {
    const c = await h.callIn(srv.url(h.customerToken()));
    await c.json('say');
    assert.equal(ears.made[0].opts.silenceMs, 250);
    const e = ears.made[0].opts;
    e.onFinal({ text: 'the engine and', lang: 'en' });
    await h.sleep(100);
    assert.equal(c.all('say').filter((m) => m.promptId === 'echo').length, 0, 'the long hold (2 s) still applies');
    e.onFinal({ text: 'the brakes.', lang: 'en' }); // short hold 0
    assert.equal((await c.json('say', (m) => m.promptId === 'echo')).clauses[0].text, 'You said: the engine and the brakes.');
    e.onFinal({ text: 'yes', lang: 'en' }); // a fast answer
    await c.json('say', (m) => m.promptId === 'echo' && m.clauses[0].text === 'You said: yes.');
    c.close();
  } finally {
    await srv.close();
  }
  // Without settings given, the gateway reads them once from the environment.
  const before = process.env.CARFIX_STT_SILENCE_MS;
  process.env.CARFIX_STT_SILENCE_MS = '700';
  const ears2 = h.fakeEars();
  const env = await h.voiceServer({ mouth: null, createEars: ears2.createEars });
  try {
    const c = await h.callIn(env.url(h.customerToken()));
    await c.json('say');
    assert.equal(ears2.made[0].opts.silenceMs, 700);
    c.close();
  } finally {
    if (before === undefined) delete process.env.CARFIX_STT_SILENCE_MS;
    else process.env.CARFIX_STT_SILENCE_MS = before;
    await env.close();
  }
});

test('Voice warm-up: the fixed sentences once, capped per language, one log line, never fatal', async () => {
  const { warmUp, warmUpSentences, SPEED_DEFAULTS } = require('../server/voice/session');
  const en = warmUpSentences('en');
  for (const s of ['What is the problem with your car?', 'Which car is it?', 'Which area and city are you in?', 'Shall I book it?', 'Our team is still busy with another caller.', "We'll call you back on this number as soon as someone is free.", 'Goodbye.']) {
    assert.ok(en.includes(s), s);
  }
  assert.ok(!en.some((s) => /\{|CF\d/.test(s)), 'no placeholders');
  assert.ok(en.includes('Hello, this is CarFix.'), 'the brand is filled in');
  assert.equal(new Set(en).size, en.length);
  assert.ok(warmUpSentences('ta').some((s) => /[஀-௿]/.test(s)));

  const spoken = [];
  const mouth = { speak: async (r) => (spoken.push(r), r.text === 'Done.' ? Promise.reject(new Error('down')) : { audio: Buffer.alloc(9), mime: 'audio/mpeg' }) };
  const log = h.quietLog();
  const r = await warmUp({ mouth, langs: ['en', 'hi'], maxChars: 200, log });
  assert.ok(r.sentences > 2 && r.chars <= 400);
  assert.equal(spoken.length, r.sentences);
  assert.ok(spoken.every((x) => x.cache === true));
  assert.ok(spoken.filter((x) => x.lang === 'en').reduce((n, x) => n + x.text.length, 0) <= 200);
  assert.ok(spoken.some((x) => x.lang === 'hi'));
  assert.equal(log.lines.length, 1);
  assert.match(log.lines[0], /voice warm-up \(en, hi\): sent \d+ sentences, \d+ characters/);
  const full = await warmUp({ mouth, langs: ['en'], log });
  assert.ok(full.chars <= SPEED_DEFAULTS.warmupMaxChars);
  assert.equal(full.failed, 1, 'a failure is counted, not thrown');

  // At start, with the setting on: in the background, and start-up is not held up by a slow voice.
  let release;
  const slow = { calls: [], speak(r) { this.calls.push(r); return new Promise((ok) => { release = ok; }); } };
  const srv = await h.voiceServer({ mouth: slow, speed: { ...SPEED_DEFAULTS, ttsWarmup: true, warmupLangs: ['en'] } });
  try {
    assert.equal(slow.calls.length, 1, 'warming started');
    assert.equal(slow.calls[0].text, 'Hello, this is CarFix.');
    const c = await h.callIn(srv.url(h.customerToken()));
    await c.json('ready'); // the server answers while the warm-up waits
    c.close();
  } finally {
    release(null);
    await srv.close();
  }
});

test('A warmed sentence is served from the mouth\'s cache even when the line is not marked cacheable', async () => {
  let made = 0;
  const mouth = createSarvamMouth({ synthesize: async () => (made += 1, { data: Buffer.alloc(10), mime: 'audio/mpeg' }), available: () => true, onUsedUp: () => {} });
  await mouth.speak({ text: 'Which car is it?', lang: 'en', cache: true }); // the warm-up
  await mouth.speak({ text: 'Which car is it?', lang: 'en', cache: false }); // call.js's reply
  assert.equal(made, 1);
  await mouth.speak({ text: 'Okay, brake repair.', lang: 'en', cache: false });
  await mouth.speak({ text: 'Okay, brake repair.', lang: 'en', cache: false });
  assert.equal(made, 3, 'lines not marked cacheable are still not stored');
});
