'use strict';

// CARFIX_VOICE_ENGINE=gemini over a real voice socket, with a fake Gemini lane the test
// drives by hand: the streamed voice, the live transcript, tools on call.js's own call,
// and every way into the cascade (connect failure, an error mid-call, a transfer).

const test = require('node:test');
const assert = require('node:assert/strict');
const { call, bookings } = require('./helpers');
const h = require('./voice-helpers');
const { createHybridConductorFactory, languageOf } = require('../server/voice/hybrid-conductor');

const LIVE = 'audio/pcm;rate=16000';
const quiet = { info() {}, warn() {}, error() {} };

/** A Gemini lane the test drives: lane.opts.on.* are Gemini's side. */
function fakeLanes({ fail = null } = {}) {
  const made = [];
  const createLane = (opts) => {
    const lane = {
      opts,
      on: opts.on,
      pushed: 0,
      texts: [],
      responses: [],
      closed: false,
      ready: fail ? Promise.reject(Object.assign(new Error('refused'), { code: fail })) : Promise.resolve(),
      push() {
        lane.pushed += 1;
      },
      sendText(t) {
        lane.texts.push(t);
      },
      respond(id, name, result) {
        lane.responses.push({ id, name, result });
      },
      close() {
        lane.closed = true;
      },
      stats: { model: 'fake-live' },
    };
    lane.ready.catch(() => {});
    made.push(lane);
    return lane;
  };
  return { createLane, made };
}

async function geminiServer({ fail = null, ears = h.fakeEars(), extra = {} } = {}) {
  const lanes = fakeLanes({ fail });
  const events = [];
  const srv = await h.voiceServer({
    createConductor: createHybridConductorFactory({ createLane: lanes.createLane, env: { GEMINI_API_KEY: 'test' }, log: quiet, connectMs: 500 }),
    createEars: ears.createEars,
    mouth: h.fakeMouth(),
    onCallEvent: (callId, e) => events.push({ callId, ...e }),
    ...extra,
  });
  Object.assign(srv, { lanes, events, ears });
  srv.v1 = () => (events.find((e) => e.name === 'call.started') || {}).data.callId;
  return srv;
}

/** Ask the fake lane for one tool call and wait for our answer. */
async function tool(lane, name, args = {}) {
  const id = `fc${lane.responses.length + 1}-${name}`;
  lane.on.toolCalls([{ id, name, args }]);
  await h.until(() => lane.responses.some((r) => r.id === id) || lane.closed);
  const r = lane.responses.find((x) => x.id === id);
  return r ? r.result : null;
}

test('The native-audio lane: Gemini greets, its voice streams down, the caller\'s words come back as partial and final, captions as say', async () => {
  const srv = await geminiServer();
  try {
    const c = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    await c.json('lane', (m) => m.value === 'native-audio');
    const lane = srv.lanes.made[0];
    assert.equal(srv.ears.made.length, 0, 'no paid speech to text while Gemini listens');
    assert.match(lane.texts[0], /Say the greeting now/);
    assert.match(lane.opts.systemInstruction, /Hello, this is CarFix/);

    // Mic frames go to Gemini.
    for (let i = 0; i < 3; i++) c.sendBinary(h.upFrame(i));
    await h.until(() => lane.pushed === 3);

    lane.on.audio(Buffer.alloc(640, 3));
    lane.on.said({ text: "Hello, this is CarFix. What's the " });
    lane.on.said({ text: 'problem with your car?' });
    lane.on.turnComplete();
    const bin = await c.binary();
    assert.equal(bin.length, 8 + 640);
    const gen = bin.readUInt32LE(4);
    // Captions go out a sentence at a time, all on the reply's generation.
    const first = await c.json('say');
    const second = await c.json('say');
    assert.deepEqual([first.lane, first.genId, second.genId], ['native-audio', gen, gen]);
    assert.equal(`${first.clauses[0].text} ${second.clauses[0].text}`, "Hello, this is CarFix. What's the problem with your car?");
    assert.equal(c.all('audio_start').length, 0, 'never voiced again by text to speech');

    lane.on.heard({ text: 'my brakes ' });
    lane.on.heard({ text: 'squeak' });
    assert.equal((await c.json('partial', (m) => m.text === 'my brakes squeak')).turnSeq, 1);
    await tool(lane, 'identify_problem', { description: 'my brakes squeak' });
    const final = await c.json('final');
    assert.deepEqual([final.text, final.turnSeq], ['my brakes squeak', 1]);

    // The caller talks over the reply: a clear for that generation.
    lane.on.audio(Buffer.alloc(640, 4));
    const next = await c.binary((b) => b.readUInt32LE(4) > gen);
    lane.on.interrupted();
    assert.equal((await c.json('clear')).genId, next.readUInt32LE(4));

    // The record: call.js's call, saved, with both sides of the transcript.
    const saved = bookings.savedCall(srv.v1()).view;
    assert.equal(saved.job.code, 'BRK-SVC');
    assert.deepEqual(
      saved.transcript.map((t) => t.who),
      ['assistant', 'caller'],
    );
    c.close();
  } finally {
    await srv.close();
  }
});

test('Tools book the visit; end_call then the goodbye ends the call as booked with the booking id', async () => {
  const srv = await geminiServer();
  try {
    const c = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    await c.json('lane', (m) => m.value === 'native-audio');
    const lane = srv.lanes.made[0];
    assert.equal((await tool(lane, 'identify_problem', { description: 'AC is not cooling' })).jobs[0].code, 'AC-SVC');
    await tool(lane, 'identify_car', { said: 'Hyundai Creta' });
    await tool(lane, 'check_area', { said: 'HSR Layout' });
    const q = await tool(lane, 'get_quote');
    assert.equal(q.ok, true);
    const view = await c.json('call', (m) => m.view && m.view.offer);
    assert.ok(view.view.offer.low > 0, 'the customer app gets the offer card');
    const slots = await tool(lane, 'find_slots', { part: 'evening' });
    lane.on.heard({ text: 'Yes, please book it.' }); // book_visit needs the caller's own yes
    const b = await tool(lane, 'book_visit', { slot_id: slots.slots[0].slot_id });
    assert.match(b.booking_id, /^CF/);
    await tool(lane, 'end_call');
    lane.on.audio(Buffer.alloc(320));
    lane.on.said({ text: 'Thank you, goodbye.' });
    lane.on.turnComplete();
    const ended = await c.json('ended');
    assert.deepEqual(ended, { type: 'ended', reason: 'booked', caseRef: b.booking_id });
    assert.equal(bookings.savedCall(srv.v1()).view.status, 'booked');
    assert.ok(srv.events.some((e) => e.name === 'call.tool' && e.data.name === 'book_visit' && e.data.ok));
    assert.ok(lane.closed);
  } finally {
    await srv.close();
  }
});

test('Gemini errors mid-call: the cascade takes the same call and asks only for what is missing', async () => {
  const srv = await geminiServer();
  try {
    const c = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    await c.json('lane', (m) => m.value === 'native-audio');
    const lane = srv.lanes.made[0];
    await tool(lane, 'identify_problem', { description: 'my brakes squeak' });
    await tool(lane, 'identify_car', { said: 'Maruti Swift' });
    lane.on.audio(Buffer.alloc(640));
    lane.on.error(Object.assign(new Error('closed'), { code: 'closed' }));

    const back = await c.json('lane', (m) => m.reason === 'gemini_closed');
    assert.equal(back.value, 'cascade');
    assert.equal(back.listen, 'server');
    assert.equal(srv.ears.made.length, 1, 'the ears open for the cascade');
    await c.json('clear'); // the cut-off reply is dropped
    const ask = await c.json('say', (m) => m.lane !== 'native-audio');
    assert.equal(ask.clauses.map((x) => x.text).join(' '), 'Which area are you in?');
    assert.ok(ask.genId > c.all('clear')[0].genId, 'the cascade\'s generations come after Gemini\'s');
    await c.json('audio_end', (m) => m.genId === ask.genId);
    assert.ok(srv.events.some((e) => e.name === 'call.lane' && e.data.lane === 'cascade' && e.data.reason === 'gemini_closed'));

    // The caller answers through the cascade's ears: the price and time come next, from call.js.
    const ears = srv.ears.made[0];
    ears.opts.onFinal({ text: 'Indiranagar', lang: 'en' });
    const quote = await c.json('say', (m) => /rupees/.test(m.clauses.map((x) => x.text).join(' ')), 3000);
    assert.match(quote.clauses.map((x) => x.text).join(' '), /Brake .* rupees.*Shall I book it\?/s);
    const v1 = srv.v1();
    assert.equal(call.getCall(v1).step, 'choose');
    assert.equal(call.getCall(v1).car.name, 'Maruti Swift');
    c.close();
  } finally {
    await srv.close();
  }
});

test('Gemini never connects: the cascade greets, on the same call record', async () => {
  const srv = await geminiServer({ fail: 'setup_refused' });
  try {
    const c = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    const lane = await c.json('lane', (m) => m.reason === 'gemini_setup_refused');
    assert.equal(lane.value, 'cascade');
    const greet = await c.json('say');
    assert.equal(greet.clauses.map((x) => x.text).join(' '), "Hello, this is CarFix. What's the problem with your car?");
    await c.json('audio_end', (m) => m.genId === greet.genId);
    assert.equal(srv.ears.made.length, 1);
    c.close();
  } finally {
    await srv.close();
  }
});

test('A client that cannot play the stream, or a language off the lane: the plain cascade from the start', async () => {
  const srv = await geminiServer();
  try {
    const old = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg'] });
    assert.equal((await old.json('say')).promptId, 'v1.greet');
    const kn = await h.callIn(srv.url(h.customerToken({ lang: 'kn' })), { out: ['audio/mpeg', LIVE] });
    assert.equal((await kn.json('lane', (m) => m.reason === 'language_not_on_lane')).value, 'cascade');
    assert.equal((await kn.json('say')).promptId, 'v1.greet');
    assert.equal(srv.lanes.made.length, 0);
    assert.equal(srv.ears.made.length, 2);
    old.close();
    kn.close();
  } finally {
    await srv.close();
  }
});

test('transfer_to_desk: Gemini stops, the cascade hands the call to the desk queue (no desk: the callback line)', async () => {
  const srv = await geminiServer();
  try {
    const c = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    await c.json('lane', (m) => m.value === 'native-audio');
    const lane = srv.lanes.made[0];
    const e = await tool(lane, 'identify_problem', { description: 'there is smoke coming from the bonnet' });
    assert.equal(e.emergency, true);
    lane.on.toolCalls([{ id: 'x', name: 'transfer_to_desk', args: { reason: 'emergency' } }]);
    await c.json('lane', (m) => m.reason === 'transfer');
    assert.ok(lane.closed);
    assert.equal(lane.responses.some((r) => r.id === 'x'), false, 'Gemini gets no answer: it is gone');
    // Nobody at the desk: the safety line and the callback promise, then the call ends.
    const ended = await c.json('ended', undefined, 5000);
    assert.equal(ended.reason, 'callback');
    const said = c.all('say').filter((m) => m.lane !== 'native-audio').map((m) => m.clauses.map((x) => x.text).join(' ')).join(' ');
    assert.match(said, /112|safe/i);
    const saved = bookings.savedCall(srv.v1()).view;
    assert.equal(saved.handoffReason, 'emergency');
  } finally {
    await srv.close();
  }
});

test('transfer_to_desk with a desk signed in: holding, then a person takes the call on the live line', async () => {
  const srv = await geminiServer();
  try {
    const d = h.connect(srv.url(h.deskToken()));
    await d.opened;
    d.send({ type: 'hello', v: 1 });
    await d.json('ready');
    const c = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    await c.json('lane', (m) => m.value === 'native-audio');
    const lane = srv.lanes.made[0];
    await tool(lane, 'identify_problem', { description: 'I was charged twice for the last visit, I want to complain' });
    lane.on.toolCalls([{ id: 't', name: 'transfer_to_desk', args: { reason: 'complaint' } }]);
    await c.json('state', (m) => m.value === 'holding', 3000);
    const offer = await d.json('offer', undefined, 3000).catch(() => null);
    const ticketId = offer ? offer.ticketId : (await d.json('queue', (m) => m.tickets && m.tickets.length)).tickets[0].ticketId;
    d.send({ type: 'accept', ticketId });
    await c.json('state', (m) => m.value === 'with_person', 6000);
    d.close();
    c.close();
  } finally {
    await srv.close();
  }
});

test('The caller\'s language from their words: Tamil script, Devanagari, Tanglish', () => {
  assert.equal(languageOf('என் கார் ஸ்டார்ட் ஆகல'), 'ta');
  assert.equal(languageOf('गाड़ी गरम हो रही है'), 'hi');
  assert.equal(languageOf('Side mirror udainju pochu Indiranagar la irukken'), 'ta');
  assert.equal(languageOf('My brakes squeak'), null);
});

test('The caller\'s line drops mid-call: the cascade keeps the call, and picks it up when they call back', async () => {
  const srv = await geminiServer();
  try {
    const tok = () => h.customerToken({ sub: 'cust-drop-gemini' });
    const c = await h.callIn(srv.url(tok()), { out: ['audio/mpeg', LIVE] });
    await c.json('lane', (m) => m.value === 'native-audio');
    const lane = srv.lanes.made[0];
    await tool(lane, 'identify_problem', { description: 'my brakes squeak' });
    await tool(lane, 'identify_car', { said: 'Hyundai Creta' });
    c.ws.close(4000); // not a hang-up: the line dropped
    await h.until(() => lane.closed);
    const again = await h.callIn(srv.url(tok()), { out: ['audio/mpeg', LIVE] });
    assert.equal((await again.json('resumed')).from, 'connection_lost');
    assert.equal((await again.json('lane', (m) => m.reason === 'resumed')).value, 'cascade');
    const line = await again.json('say');
    assert.match(line.clauses.map((x) => x.text).join(' '), /cut off.*brake.*Creta/i);
    assert.equal(srv.lanes.made.length, 1, 'no second Gemini session');
    again.close();
  } finally {
    await srv.close();
  }
});
