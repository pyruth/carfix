'use strict';

// The Gemini lane's guards (docs/gemini-lane.md, "Not done yet"): no booking without the
// caller's own yes, the per-call listening budget, Gemini saying the safety line itself,
// the early greeting while Gemini connects, echo, and a second car on one call.
// Fake Gemini lanes and a fake Live server; no keys, no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocketServer } = require('ws');
const { call, bookings, customer } = require('./helpers');
const h = require('./voice-helpers');
const P = require('../server/voice/prompts');
const { createLaneTools, MAX_BOOKINGS } = require('../server/voice/lane-tools');
const { createHybridConductorFactory } = require('../server/voice/hybrid-conductor');
const { createGeminiLane, setupMessage, settingsFrom } = require('../server/voice/gemini-lane');

const LIVE = 'audio/pcm;rate=16000';
const quiet = { info() {}, warn() {}, error() {} };

/* ---------- helpers ---------- */

function fresh({ lang = 'en', who = null } = {}) {
  const r = call.startCall({ lang, customer: who });
  const t = createLaneTools({ callId: r.callId, log: quiet });
  return { t, c: call.getCall(r.callId) };
}

/** Problem, car, area, quote and slots: ready to book. */
function upToSlots(t, { car = 'Maruti Swift', problem = 'my brakes squeak' } = {}) {
  t.run('identify_problem', { description: problem });
  t.run('identify_car', { said: car });
  t.run('check_area', { said: 'Indiranagar' });
  assert.equal(t.run('get_quote').ok, true);
  const s = t.run('find_slots', {});
  assert.equal(s.ok, true);
  return s;
}

/** A Gemini lane the test drives (as in gemini-voice.test.js); `ready` can be held back. */
function fakeLanes({ ready = () => Promise.resolve() } = {}) {
  const made = [];
  const createLane = (opts) => {
    const lane = {
      opts,
      on: opts.on,
      pushed: 0,
      texts: [],
      responses: [],
      closed: false,
      ready: ready(),
      push() {
        lane.pushed += 1;
      },
      sendText(text, o = {}) {
        lane.texts.push({ text, turnComplete: o.turnComplete !== false });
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

async function geminiServer({ lanes = fakeLanes(), conductor = {} } = {}) {
  const ears = h.fakeEars();
  const events = [];
  const srv = await h.voiceServer({
    createConductor: createHybridConductorFactory({ createLane: lanes.createLane, env: { GEMINI_API_KEY: 'test' }, log: quiet, connectMs: 500, ...conductor }),
    createEars: ears.createEars,
    mouth: h.fakeMouth(),
    onCallEvent: (callId, e) => events.push({ callId, ...e }),
  });
  Object.assign(srv, { lanes, events, ears });
  srv.v1 = () => (events.find((e) => e.name === 'call.started') || {}).data.callId;
  return srv;
}

async function tool(lane, name, args = {}) {
  const id = `fc${lane.responses.length + 1}-${name}-${Math.random().toString(36).slice(2, 6)}`;
  lane.on.toolCalls([{ id, name, args }]);
  await h.until(() => lane.responses.some((r) => r.id === id) || lane.closed);
  const r = lane.responses.find((x) => x.id === id);
  return r ? r.result : null;
}

const spoken = (c) =>
  c
    .all('say')
    .filter((m) => m.lane !== 'native-audio')
    .map((m) => m.clauses.map((x) => x.text).join(' '))
    .join(' ');

/* ---------- 1. booking needs the caller's yes ---------- */

test('Gap 1: book_visit refuses without the caller\'s own yes, and never books after a no', () => {
  const { t, c } = fresh();
  const s = upToSlots(t);
  const none = t.run('book_visit', { slot_id: s.slots[0].slot_id });
  assert.equal(none.ok, false);
  assert.equal(none.error, 'no_yes_heard');
  assert.match(none.action, /Shall I book it\?/);
  t.heard('Hmm, the first one maybe');
  assert.equal(t.run('book_visit', { slot_id: s.slots[0].slot_id }).error, 'no_yes_heard');
  t.heard('No, not that time');
  const no = t.run('book_visit', { slot_id: s.slots[0].slot_id });
  assert.equal(no.error, 'caller_said_no');
  assert.equal(c.bookingsMade.length, 0);
  t.heard('Okay yes, book it');
  assert.equal(t.run('book_visit', { slot_id: s.slots[0].slot_id }).ok, true);
  assert.equal(c.bookingsMade.length, 1);
});

test('Gap 1: a yes said before the times were offered does not count; Hindi and Tamil yes and no work', () => {
  const { t } = fresh({ lang: 'hi' });
  t.heard('हाँ'); // before find_slots
  const s = upToSlots(t);
  assert.equal(t.run('book_visit', { slot_id: s.slots[0].slot_id }).error, 'no_yes_heard');
  t.heard('नहीं, अभी नहीं');
  assert.equal(t.run('book_visit', { slot_id: s.slots[0].slot_id }).error, 'caller_said_no');
  t.heard('हाँ, बुक कर दीजिए');
  assert.equal(t.run('book_visit', { slot_id: s.slots[0].slot_id }).ok, true);

  const ta = fresh({ lang: 'ta' });
  const st = upToSlots(ta.t);
  ta.t.heard('வேண்டாம்');
  assert.equal(ta.t.run('book_visit', { slot_id: st.slots[0].slot_id }).error, 'caller_said_no');
  ta.t.heard('சரி புக் பண்ணுங்க');
  assert.equal(ta.t.run('book_visit', { slot_id: st.slots[0].slot_id }).ok, true);
});

/* ---------- 6. a second car on one call ---------- */

test('Gap 6: a second booking for another car on the same call; no third; the same car at the same time is refused', () => {
  const { t, c } = fresh();
  const s1 = upToSlots(t);
  t.heard('yes please');
  const b1 = t.run('book_visit', { slot_id: s1.slots[0].slot_id });
  assert.equal(b1.ok, true);
  assert.match(b1.action, /another car/);
  // Right away again, with no other car named: refused.
  t.heard('yes');
  assert.equal(t.run('book_visit', { slot_id: s1.slots[1].slot_id }).ok, false);

  // The second car: its own problem, its own price, its own booking.
  assert.equal(t.run('identify_car', { said: 'Hyundai Creta' }).ok, true);
  t.run('identify_problem', { description: 'the AC is not cooling' });
  assert.deepEqual(c.jobs, ['AC-SVC'], 'the second car\'s problems start fresh');
  assert.equal(t.run('get_quote').ok, true);
  const s2 = t.run('find_slots', {});
  t.heard('yes, book it');
  const b2 = t.run('book_visit', { slot_id: s2.slots[0].slot_id });
  assert.equal(b2.ok, true);
  assert.equal(c.bookingsMade.length, 2);
  assert.deepEqual(c.bookingsMade.map((b) => b.car), ['Maruti Swift', 'Hyundai Creta']);
  assert.equal(bookings.getBooking(b2.booking_id).car.name, 'Hyundai Creta');
  assert.equal(c.booking.id, b2.booking_id);

  // A third: refused (call.js MAX_BOOKINGS).
  assert.equal(MAX_BOOKINGS, 2);
  t.run('identify_car', { said: 'Honda City' });
  t.run('identify_problem', { description: 'flat tyre' });
  t.run('get_quote');
  const s3 = t.run('find_slots', {});
  t.heard('yes');
  const third = t.run('book_visit', { slot_id: s3.slots[0].slot_id });
  assert.equal(third.ok, false);
  assert.match(third.action, /Two visits/);
});

test('Gap 6: the same car at the same time is refused, on this call or from the customer\'s other call', () => {
  const who = customer().customer;
  const first = fresh({ who });
  const s = upToSlots(first.t);
  first.t.heard('yes');
  const b = first.t.run('book_visit', { slot_id: s.slots[0].slot_id });
  assert.equal(b.ok, true);
  const slot = bookings.getBooking(b.booking_id).slot;

  // A new call from the same customer, the same car, and that very time offered again.
  const again = fresh({ who });
  upToSlots(again.t);
  again.t.lane.offered = [{ id: 'same', slot: { ...slot }, n: 0 }];
  again.t.heard('yes');
  const r = again.t.run('book_visit', { slot_id: 'same' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'same_car_same_time');
  assert.equal(r.booking_id, b.booking_id);
  assert.equal(again.c.bookingsMade.length, 0);

  // On the same call: the Swift again (named again), at the time it already has.
  first.t.run('identify_car', { said: 'Maruti Swift' });
  first.t.run('get_quote');
  first.t.run('find_slots', {});
  first.t.lane.offered = [{ id: 'same', slot: { ...slot }, n: 0 }];
  first.t.heard('yes');
  assert.equal(first.t.run('book_visit', { slot_id: 'same' }).error, 'same_car_same_time');
  assert.equal(first.c.bookingsMade.length, 1);
});

/* ---------- 3. the safety line from Gemini ---------- */

test('Gap 3: an emergency tells Gemini to say the exact safety line in the caller\'s language, then transfer', () => {
  for (const lang of ['en', 'hi', 'ta']) {
    const { t } = fresh({ lang });
    const e = t.run('identify_problem', { description: 'there is smoke coming from the bonnet' });
    assert.equal(e.emergency, true);
    assert.equal(e.safety_line, P.text('safety', lang));
    assert.ok(e.action.includes(P.text('safety', lang)), 'the exact words are in the action');
    assert.match(e.action, /transfer_to_desk with reason emergency/);
    assert.equal(t.lane.emergency.lang, lang);
  }
});

test('Gap 3: Gemini said the safety line: its audio plays out (no clear), and the cascade does not say it again', async () => {
  const srv = await geminiServer();
  try {
    const c = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    await c.json('lane', (m) => m.value === 'native-audio');
    const lane = srv.lanes.made[0];
    lane.on.heard({ text: 'there is smoke coming from the bonnet' });
    const e = await tool(lane, 'identify_problem', { description: 'there is smoke coming from the bonnet' });
    lane.on.audio(Buffer.alloc(3200, 5)); // 100 ms of the safety line
    lane.on.said({ text: e.safety_line });
    lane.on.toolCalls([{ id: 'x', name: 'transfer_to_desk', args: { reason: 'emergency' } }]);
    await c.json('lane', (m) => m.reason === 'transfer', 3000);
    assert.equal(c.all('clear').length, 0, 'the safety line Gemini is saying is not cut off');
    const ended = await c.json('ended', undefined, 5000);
    assert.equal(ended.reason, 'callback'); // nobody at the desk
    assert.doesNotMatch(spoken(c), /112/, 'the cascade leaves the safety line out');
    assert.match(spoken(c), /call you back/);
    assert.ok(srv.events.some((x) => x.name === 'call.lane.safety_said'));
    assert.ok(srv.events.some((x) => x.name === 'call.lane.safety_skipped'));
    assert.equal(bookings.savedCall(srv.v1()).view.handoffReason, 'emergency');
  } finally {
    await srv.close();
  }
});

test('Gap 3: with a desk online, the handoff line plays without the safety line, and the caller is queued as urgent', async () => {
  const srv = await geminiServer();
  try {
    const d = h.connect(srv.url(h.deskToken()));
    await d.opened;
    d.send({ type: 'hello', v: 1 });
    await d.json('ready');
    const c = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    await c.json('lane', (m) => m.value === 'native-audio');
    const lane = srv.lanes.made[0];
    const e = await tool(lane, 'identify_problem', { description: 'the car caught fire' });
    assert.equal(e.emergency, true);
    lane.on.audio(Buffer.alloc(1600, 5));
    lane.on.said({ text: e.safety_line });
    lane.on.toolCalls([{ id: 'x', name: 'transfer_to_desk', args: { reason: 'emergency' } }]);
    const line = await c.json('say', (m) => m.lane !== 'native-audio', 3000);
    const text = line.clauses.map((x) => x.text).join(' ');
    assert.match(text, /connecting you to our team/);
    assert.doesNotMatch(text, /112/);
    await c.json('state', (m) => m.value === 'holding', 3000);
    const offer = await d.json('offer', undefined, 3000).catch(() => null);
    const queue = offer ? null : await d.json('queue', (m) => m.tickets && m.tickets.length);
    const ticket = offer || queue.tickets[0];
    assert.equal(ticket.urgent, true);
    d.close();
    c.close();
  } finally {
    await srv.close();
  }
});

/* ---------- 2. the per-call listening budget ---------- */

test('Gap 2: only voiced audio counts; at the cap the cascade takes the call with reason call_limit', async () => {
  const srv = await geminiServer({ conductor: { maxListenSec: 0.1 } }); // 5 frames of 20 ms
  try {
    const c = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    await c.json('lane', (m) => m.value === 'native-audio');
    const lane = srv.lanes.made[0];
    await tool(lane, 'identify_problem', { description: 'my brakes squeak' });
    // Silence (RMS 0) goes to Gemini but is not counted.
    for (let i = 0; i < 20; i++) c.sendBinary(h.upFrame(i, 320, 0));
    await h.until(() => lane.pushed === 20);
    assert.equal(srv.events.some((e) => e.name === 'call.lane' && e.data.reason === 'call_limit'), false);
    // Speech: five frames reach the cap.
    for (let i = 20; i < 25; i++) c.sendBinary(h.upFrame(i, 320, 40));
    const back = await c.json('lane', (m) => m.reason === 'call_limit', 3000);
    assert.equal(back.value, 'cascade');
    assert.ok(lane.closed);
    assert.equal(srv.ears.made.length, 1, 'the cascade\'s ears take over');
    const ask = await c.json('say', (m) => m.lane !== 'native-audio');
    assert.equal(ask.clauses.map((x) => x.text).join(' '), P.text('ask_car', 'en'));
    assert.equal(call.getCall(srv.v1()).step, 'car', 'the cascade asks for the first thing still missing');
    assert.ok(call.getCall(srv.v1()).listenedSec >= 0.1);
    c.close();
  } finally {
    await srv.close();
  }
});

/* ---------- 4. the greeting while Gemini connects ---------- */

test('Gap 4: Gemini is opened when the conductor is made; slow to connect, the fixed greeting plays through TTS and Gemini is told not to greet', async () => {
  let release;
  const lanes = fakeLanes({ ready: () => new Promise((r) => (release = r)) });
  const srv = await geminiServer({ lanes, conductor: { earlyGreetMs: 50, connectMs: 3000 } });
  try {
    const c = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    const greet = await c.json('say', (m) => m.promptId === 'v1.greet', 2000);
    assert.equal(greet.lane, 'template');
    assert.equal(greet.clauses.map((x) => x.text).join(' '), "Hello, this is CarFix. What's the problem with your car?");
    await c.json('audio_start', (m) => m.genId === greet.genId); // voiced by the cascade's TTS
    release();
    await c.json('lane', (m) => m.value === 'native-audio');
    const lane = lanes.made[0];
    assert.equal(lane.texts.length, 1);
    assert.match(lane.texts[0].text, /already said the greeting.*Do not greet again/s);
    assert.equal(lane.texts[0].turnComplete, false, 'a note, not a turn to answer');
    // Gemini's first reply comes on a newer generation than the greeting.
    lane.on.audio(Buffer.alloc(640, 3));
    const bin = await c.binary((b) => b.length === 8 + 640); // the stream frame (the greeting's TTS audio comes as binary too)
    assert.ok(bin.readUInt32LE(4) > greet.genId);
    assert.ok(srv.events.some((e) => e.name === 'call.lane.early_greeting'));
    c.close();
  } finally {
    await srv.close();
  }
});

test('Gap 4: the Gemini session is asked for when the conductor is made, before start (hello)', () => {
  const { createHybridConductor } = require('../server/voice/hybrid-conductor');
  const lanes = fakeLanes();
  const conductor = createHybridConductor({ session: { nativeAudio: true, lang: 'en' }, createLane: lanes.createLane, env: { GEMINI_API_KEY: 'k' }, log: quiet });
  assert.equal(lanes.made.length, 1);
  conductor.end('hangup');
  assert.ok(lanes.made[0].closed);
  // Not on the lane (no key): nothing is opened.
  createHybridConductor({ session: { nativeAudio: true, lang: 'en' }, createLane: lanes.createLane, env: {}, log: quiet });
  assert.equal(lanes.made.length, 1);
});

test('Gap 4: Gemini ready in time: no early greeting; Gemini greets. Never ready after an early greeting: the cascade listens, no second greeting', async () => {
  const srv = await geminiServer({ conductor: { earlyGreetMs: 300 } });
  try {
    const c = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    await c.json('lane', (m) => m.value === 'native-audio');
    await h.sleep(350);
    assert.equal(c.all('say').length, 0);
    assert.match(srv.lanes.made[0].texts[0].text, /Say the greeting now/);
    c.close();
  } finally {
    await srv.close();
  }
  const slow = await geminiServer({
    lanes: fakeLanes({ ready: () => new Promise((resolve, reject) => setTimeout(() => reject(Object.assign(new Error('refused'), { code: 'setup_refused' })), 150)) }),
    conductor: { earlyGreetMs: 30 },
  });
  try {
    const c = await h.callIn(slow.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    await c.json('say', (m) => m.promptId === 'v1.greet');
    const back = await c.json('lane', (m) => m.reason === 'gemini_setup_refused', 2000);
    assert.equal(back.value, 'cascade');
    await h.sleep(100);
    assert.equal(c.all('say').length, 1, 'the greeting is not said twice');
    // The caller answers the greeting through the cascade's ears.
    slow.ears.made[0].opts.onFinal({ text: 'my brakes squeak', lang: 'en' });
    const next = await c.json('say', (m) => m.promptId !== 'v1.greet', 3000);
    assert.match(next.clauses.map((x) => x.text).join(' '), /car/i);
    c.close();
  } finally {
    await slow.close();
  }
});

/* ---------- 5. echo ---------- */

test('Gap 5: the agent\'s own words coming back are ignored (not a turn, no tool runs); the caller\'s own yes still books', async () => {
  const srv = await geminiServer();
  try {
    const c = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    await c.json('lane', (m) => m.value === 'native-audio');
    const lane = srv.lanes.made[0];
    await tool(lane, 'identify_problem', { description: 'AC is not cooling' });
    await tool(lane, 'identify_car', { said: 'Hyundai Creta' });
    await tool(lane, 'check_area', { said: 'HSR Layout' });
    await tool(lane, 'get_quote');
    const slots = await tool(lane, 'find_slots', {});
    // The agent offers the time; its voice comes back through the laptop speaker.
    lane.on.audio(Buffer.alloc(640, 3));
    lane.on.said({ text: 'The first time is tomorrow at 10 am. Shall I book it?' });
    lane.on.turnComplete();
    lane.on.heard({ text: 'Shall I book it' });
    const echoed = await tool(lane, 'book_visit', { slot_id: slots.slots[0].slot_id });
    assert.equal(echoed.ok, false);
    assert.equal(echoed.error, 'echo');
    assert.ok(srv.events.some((e) => e.name === 'lane.echo_ignored' && e.data.tool === 'book_visit'));
    assert.equal(call.getCall(srv.v1()).bookingsMade.length, 0);
    assert.equal(call.getCall(srv.v1()).transcript.some((t) => t.who === 'caller' && /book it/.test(t.text)), false, 'not in the transcript');
    assert.equal(c.all('final').length, 0, 'no final for the echo');

    // One word is never echo; the caller's own "yes" books.
    lane.on.heard({ text: 'Yes.' });
    const b = await tool(lane, 'book_visit', { slot_id: slots.slots[0].slot_id });
    assert.equal(b.ok, true);
    assert.equal((await c.json('final')).text, 'Yes.');
    c.close();
  } finally {
    await srv.close();
  }
});

test('Gap 5: echo is only the agent\'s recent words: a real answer that shares a word or two still counts', async () => {
  const srv = await geminiServer();
  try {
    const c = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    await c.json('lane', (m) => m.value === 'native-audio');
    const lane = srv.lanes.made[0];
    lane.on.audio(Buffer.alloc(640, 3));
    lane.on.said({ text: 'Which car do you have?' });
    lane.on.turnComplete();
    lane.on.heard({ text: 'I have a Hyundai Creta' });
    const r = await tool(lane, 'identify_car', { said: 'Hyundai Creta' });
    assert.equal(r.ok, true);
    assert.equal((await c.json('final')).text, 'I have a Hyundai Creta');
    assert.equal(srv.events.some((e) => e.name === 'lane.echo_ignored'), false);
    c.close();
  } finally {
    await srv.close();
  }
});

test('Gap 5: words that began after the agent stopped are never echo: "Yes, book it" after "Shall I book it?" books', async () => {
  const srv = await geminiServer();
  try {
    const c = await h.callIn(srv.url(h.customerToken()), { out: ['audio/mpeg', LIVE] });
    await c.json('lane', (m) => m.value === 'native-audio');
    const lane = srv.lanes.made[0];
    await tool(lane, 'identify_problem', { description: 'AC is not cooling' });
    await tool(lane, 'identify_car', { said: 'Hyundai Creta' });
    await tool(lane, 'check_area', { said: 'HSR Layout' });
    await tool(lane, 'get_quote');
    const slots = await tool(lane, 'find_slots', {});
    lane.on.audio(Buffer.alloc(640, 3));
    lane.on.said({ text: 'Shall I book it?' });
    lane.on.turnComplete();
    await h.sleep(900); // the agent's voice ended a while ago
    lane.on.heard({ text: 'Yes, book it' });
    const b = await tool(lane, 'book_visit', { slot_id: slots.slots[0].slot_id });
    assert.equal(b.ok, true);
    assert.equal(srv.events.some((e) => e.name === 'lane.echo_ignored'), false);
    c.close();
  } finally {
    await srv.close();
  }
});

test('Gap 5: activity detection: low start sensitivity and 300 ms of speech before a start counts (a short burst does not)', () => {
  const vad = setupMessage({ settings: settingsFrom({}), lang: 'en', systemInstruction: 'x', tools: [] }).setup.realtimeInputConfig.automaticActivityDetection;
  assert.equal(vad.startOfSpeechSensitivity, 'START_SENSITIVITY_LOW');
  assert.equal(vad.endOfSpeechSensitivity, 'END_SENSITIVITY_LOW');
  assert.equal(vad.prefixPaddingMs, 300);
  assert.equal(vad.disabled, false);
});

test('gemini-lane: sendText with turnComplete false adds a note without asking for a reply', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  const seen = [];
  wss.on('connection', (sock) =>
    sock.on('message', (data) => {
      const msg = JSON.parse(String(data));
      seen.push(msg);
      if (msg.setup) sock.send(JSON.stringify({ setupComplete: {} }));
    }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const lane = createGeminiLane({ env: { GEMINI_API_KEY: 'k' }, url: `ws://127.0.0.1:${server.address().port}`, log: quiet });
    await lane.ready;
    lane.sendText('[greeted]', { turnComplete: false });
    lane.sendText('hello');
    await h.until(() => seen.filter((m) => m.clientContent).length === 2);
    const [note, turn] = seen.filter((m) => m.clientContent).map((m) => m.clientContent);
    assert.equal(note.turnComplete, false);
    assert.equal(turn.turnComplete, true);
    lane.close();
  } finally {
    wss.clients.forEach((s) => s.terminate());
    await new Promise((r) => server.close(r));
  }
});

test('CARFIX_GEMINI_LANGS=ta: only Tamil calls take the Gemini lane; English and Hindi stay on the cascade', async () => {
  const { createHybridConductorFactory } = require('../server/voice/hybrid-conductor');
  const why = {};
  for (const lang of ['ta', 'en', 'hi']) {
    // No key, so Tamil stops at the key check: that shows it got past the language check.
    const make = createHybridConductorFactory({ env: { CARFIX_GEMINI_LANGS: 'ta', GEMINI_API_KEY: '' } });
    const c = make({ callId: `c-${lang}`, session: { lang, nativeAudio: true, direction: 'inbound' }, emit: (a) => {
      if (a && a.type === 'event' && a.name === 'call.lane') why[lang] = a.data.reason;
    } });
    await c.start();
    if (typeof c.end === 'function') await c.end('hangup');
  }
  assert.deepEqual(why, { ta: 'no_gemini_key', en: 'language_not_on_lane', hi: 'language_not_on_lane' });
});
