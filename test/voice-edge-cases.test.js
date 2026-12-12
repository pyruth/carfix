'use strict';

// The voice socket's edge cases (docs/edge-cases-plan.md rows 20 to 23):
// interruptions, long descriptions, dropped calls (their side and ours) and one
// live call per customer. call.js runs for real; keys blank, in-memory database.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const helpers = require('./helpers');

const { call, bookings } = helpers;
/** A signed-up customer: { id, name, phone }. */
const customer = () => helpers.customer().customer;
const h = require('./voice-helpers');
const { createCallConductorFactory } = require('../server/voice/call-conductor');
const { createTurnMerger, trimTurnText } = require('../server/voice/turn');

/** A server running call.js, recording call events (call.started carries call.js's own id). */
async function callServer({ options = {}, ...extra } = {}) {
  const events = [];
  const srv = await h.voiceServer({
    createConductor: createCallConductorFactory(),
    mouth: h.fakeMouth(),
    onCallEvent: (callId, e) => events.push({ callId, ...e }),
    options,
    ...extra,
  });
  srv.events = events;
  srv.v1Of = (callId) => {
    const started = events.find((e) => e.callId === callId && e.name === 'call.started');
    return started && started.data.callId;
  };
  return srv;
}

const textOf = (say) => say.clauses.map((cl) => cl.text).join(' ');

/** A mouth that holds each clause until released (or answers at once when auto is on). */
function gatedMouth() {
  const pending = [];
  const m = {
    mimes: ['audio/mpeg'],
    auto: false,
    pending,
    speak() {
      if (m.auto) return Promise.resolve({ audio: Buffer.alloc(400, 1), mime: 'audio/mpeg' });
      return new Promise((resolve) => pending.push(resolve));
    },
    release(n = Infinity) {
      while (pending.length && n-- > 0) pending.shift()({ audio: Buffer.alloc(400, 1), mime: 'audio/mpeg' });
    },
  };
  return m;
}

/** Record call.noteInterrupted (call.js's own, if it has one, still runs). */
function spyInterrupted(t) {
  const original = call.noteInterrupted;
  const notes = [];
  call.noteInterrupted = (id, o) => {
    notes.push({ id, ...o });
    return typeof original === 'function' ? original.call(call, id, o) : undefined;
  };
  t.after(() => {
    if (original) call.noteInterrupted = original;
    else delete call.noteInterrupted;
  });
  return notes;
}

/** Record bookings.releaseHoldsFor (the real one still runs). */
function spyHolds(t) {
  const original = bookings.releaseHoldsFor;
  const released = [];
  bookings.releaseHoldsFor = (holder) => {
    released.push(holder);
    return typeof original === 'function' ? original.call(bookings, holder) : { released: 0 };
  };
  t.after(() => {
    bookings.releaseHoldsFor = original;
  });
  return released;
}

/** Say the lines one at a time, each after the reply to the one before. */
async function turns(c, lines, promptIds) {
  for (let i = 0; i < lines.length; i++) {
    c.send({ type: 'text', text: lines[i] });
    await c.json('say', (m) => m.promptId === promptIds[i], 5000);
  }
}

/* ---------- 20: interruptions ---------- */

test('20: talking over the greeting stops it for good; the question asked is what gets answered', async (t) => {
  const notes = spyInterrupted(t);
  const mouth = gatedMouth();
  const srv = await callServer({ mouth });
  t.after(() => srv.close());
  const c = await h.callIn(srv.url(h.customerToken()));
  const greet = await c.json('say', (m) => m.promptId === 'v1.greet');
  assert.ok(greet.clauses.length >= 2, 'the greeting is several clauses');
  await h.until(() => mouth.pending.length >= 1);
  mouth.release(1);
  await c.json('audio_end', (m) => m.genId === greet.genId && m.clauseId === 0);
  // The caller talks over the first clause; the client has already stopped it.
  c.send({ type: 'barge_in', genId: greet.genId, clauseId: 0, playedMs: 400 });
  await h.until(() => notes.length === 1);
  assert.equal(notes[0].promptKind, 'greet');
  // Clauses already being made finish now: none of them may go out.
  mouth.auto = true;
  mouth.release();
  await h.sleep(60);
  const after = c.all('audio_start').filter((m) => m.genId === greet.genId);
  assert.deepEqual(after.map((m) => m.clauseId), [0], 'nothing of the greeting after the interruption');
  // The new turn is answered; the greeting is never resumed.
  c.send({ type: 'text', text: 'My brakes are squeaking' });
  const reply = await c.json('say', (m) => m.genId > greet.genId, 5000);
  assert.equal(reply.promptId, 'v1.car');
  assert.match(textOf(reply), /brake/i);
  await c.json('audio_end', (m) => m.genId === reply.genId);
  assert.equal(c.all('say').filter((m) => m.genId === greet.genId).length, 1, 'the greeting was never sent again');
  assert.ok(srv.events.some((e) => e.name === 'call.interrupted' && e.data.promptKind === 'greet'));
});

test('20: an interrupted price line, then "yes": call.js hears the cut-off price, then the yes as the new turn', async (t) => {
  const notes = spyInterrupted(t);
  const mouth = gatedMouth();
  mouth.auto = true;
  const srv = await callServer({ mouth });
  t.after(() => srv.close());
  const c = await h.callIn(srv.url(h.customerToken()));
  await c.json('say', (m) => m.promptId === 'v1.greet');
  await turns(c, ['My brakes are squeaking', 'Hyundai Creta'], ['v1.car', 'v1.area']);
  mouth.auto = false; // the price line is held so the caller can talk over it
  c.send({ type: 'text', text: 'Indiranagar' });
  const price = await c.json('say', (m) => m.promptId === 'v1.choose', 5000);
  assert.match(textOf(price), /rupees/);
  await h.until(() => mouth.pending.length >= 1);
  mouth.release(1);
  await c.json('audio_end', (m) => m.genId === price.genId && m.clauseId === 0);
  c.send({ type: 'barge_in', genId: price.genId, clauseId: 0, playedMs: 700 });
  await h.until(() => notes.length === 1);
  const v1 = srv.v1Of(c.all('ready')[0].callId);
  assert.deepEqual(notes[0], { id: v1, promptKind: 'choose' });
  mouth.auto = true;
  mouth.release();
  await h.sleep(60);
  assert.deepEqual(c.all('audio_start').filter((m) => m.genId === price.genId).map((m) => m.clauseId), [0]);
  // "yes" goes to call.js as the new turn (its confirmation rule is call.js's own).
  c.send({ type: 'text', text: 'yes' });
  const reply = await c.json('say', (m) => m.genId > price.genId, 5000);
  assert.ok(reply.clauses.length > 0);
  // call.js's own rule (row 20): a yes over a cut-off price is confirmed first, not booked.
  assert.match(textOf(reply), /^Just to confirm, it's about [\d,]+ to [\d,]+ rupees\. Shall I book it\?$/);
  const saved = bookings.savedCall(v1).view;
  assert.deepEqual(saved.transcript.filter((x) => x.who === 'caller').map((x) => x.text).at(-1), 'yes');
});

/* ---------- 21: a long description ---------- */

test('21: turn.js keeps merging while words keep coming, past the 8 s speaking hold; trimTurnText keeps both ends', () => {
  const clock = h.fakeClock();
  const turns = [];
  const m = createTurnMerger({ clock, onTurn: (x) => turns.push(x) });
  m.speechStart();
  m.segment('The car makes a noise when I brake.');
  for (let i = 0; i < 10; i++) {
    clock.advance(5000);
    m.activity(); // a partial: still talking
  }
  assert.equal(turns.length, 0, '50 s of talking is still one turn');
  m.segment('And it pulls to the left.');
  m.speechEnd();
  clock.advance(400);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, 'The car makes a noise when I brake. And it pulls to the left.');
  // Without words (a noise that keeps the speech detector on), the speaking hold still ends it.
  m.speechStart();
  m.segment('Hello.');
  clock.advance(8000);
  assert.equal(turns.length, 2);

  const short = 'word '.repeat(300).trim();
  assert.equal(trimTurnText(short, 1500), short, 'not trimmed up to the limit');
  const words = Array.from({ length: 600 }, (_, i) => `w${i}`).join(' ');
  const cut = trimTurnText(words, 1500);
  assert.ok(cut.length <= 1500, `${cut.length} characters`);
  assert.ok(cut.startsWith('w0 w1 w2'));
  assert.ok(cut.endsWith('w598 w599'));
  assert.match(cut, / … /);
  assert.ok(!/\bw\d*$/.test(cut.split(' … ')[0]) || cut.split(' … ')[0].split(' ').every((w) => /^w\d+$/.test(w)), 'cut at word boundaries');
});

/** A conductor that records what reaches it. */
function recordingConductor() {
  const log = { finals: [], longs: [] };
  const create = () => ({
    start() {},
    onFinal: (x) => log.finals.push(x),
    onLongTurn: (x) => log.longs.push(x),
    onPlayback() {},
    onSilence() {},
    end() {},
  });
  return { create, log };
}

test('21: 45 s of description: one "still listening" at a pause after 40 s, never cutting in; the whole turn when they stop', async (t) => {
  const clock = h.fakeClock();
  const ears = h.fakeEars();
  const { create, log } = recordingConductor();
  const srv = await h.voiceServer({ clock, createEars: ears.createEars, createConductor: create, mouth: null, options: { longTurnMs: 40_000, heartbeatMs: 10_000_000, silenceMs: [9e6, 9e6, 9e6] } });
  t.after(() => srv.close());
  const c = await h.callIn(srv.url(h.customerToken()));
  await c.json('lane');
  await h.until(() => ears.made.length === 1);
  const o = ears.made[0].opts;
  o.onSpeechStart();
  for (let s = 1; s <= 9; s++) {
    clock.advance(5000);
    o.onPartial({ text: `still talking ${s}` });
    if (s % 2 === 0) o.onFinal({ text: `Part ${s} of what is wrong with the brakes.` });
  }
  await h.sleep(10);
  assert.equal(log.longs.length, 0, 'never while the caller is talking');
  assert.equal(log.finals.length, 0, 'no cap: the turn is still open at 45 s');
  o.onSpeechEnd(); // a breath
  assert.equal(log.longs.length, 1, 'said at the first pause after 40 s');
  assert.ok(log.longs[0].ms >= 40_000);
  clock.advance(200);
  o.onSpeechStart(); // they go on
  clock.advance(3000);
  o.onPartial({ text: 'and that is all' });
  o.onFinal({ text: 'And that is all.' });
  o.onSpeechEnd();
  clock.advance(2000);
  await h.sleep(10);
  assert.equal(log.longs.length, 1, 'once per turn');
  assert.equal(log.finals.length, 1, 'one turn');
  assert.match(log.finals[0].text, /^Part 2 of .*Part 8 of what is wrong with the brakes\. And that is all\.$/);

  // A turn of more than 1,500 characters reaches the dialogue trimmed, both ends kept.
  const long = Array.from({ length: 400 }, (_, i) => `piece${i}`).join(' ');
  o.onFinal({ text: long });
  clock.advance(2000);
  await h.sleep(10);
  assert.equal(log.finals.length, 2);
  assert.ok(log.finals[1].text.length <= 1500);
  assert.ok(log.finals[1].text.startsWith('piece0 piece1'));
  assert.ok(log.finals[1].text.endsWith('piece399'));
  assert.equal(c.all('final').at(-1).text, long, 'the caller still sees every word');
});

test('21: with call.js, the backchannel is "Okay, I\'m listening." and the description is then answered', async (t) => {
  const ears = h.fakeEars();
  const srv = await callServer({ createEars: ears.createEars, options: { longTurnMs: 60 } });
  t.after(() => srv.close());
  const c = await h.callIn(srv.url(h.customerToken()));
  await c.json('say', (m) => m.promptId === 'v1.greet');
  await h.until(() => ears.made.length === 1);
  const o = ears.made[0].opts;
  o.onSpeechStart();
  o.onPartial({ text: 'my brakes' });
  await h.sleep(90);
  o.onSpeechEnd();
  const back = await c.json('say', (m) => m.promptId === 'listening_long');
  assert.equal(textOf(back), "Okay, I'm listening.");
  o.onSpeechStart();
  o.onFinal({ text: 'My brakes are squeaking.' });
  o.onSpeechEnd();
  const reply = await c.json('say', (m) => m.promptId === 'v1.car', 5000);
  assert.match(textOf(reply), /brake/i);
  assert.equal(c.all('say').filter((m) => m.promptId === 'listening_long').length, 1);
});

/* ---------- 22a: the caller's line drops ---------- */

test('22a: a signed-in caller whose line drops is picked up on their next socket: "We got cut off", the step restored', async (t) => {
  const srv = await callServer();
  t.after(() => srv.close());
  const sub = `cust-drop-${crypto.randomUUID()}`;
  const c = await h.callIn(srv.url(h.customerToken({ sub })));
  await c.json('say', (m) => m.promptId === 'v1.greet');
  await turns(c, ['My brakes are squeaking', 'Hyundai Creta'], ['v1.car', 'v1.area']);
  const v1 = srv.v1Of(c.all('ready')[0].callId);
  c.close(4000); // not a hang-up: the line dropped
  await h.until(() => srv.gateway.parked.size === 1);
  assert.equal(srv.gateway.sessions.size, 0);
  assert.equal(call.callStatus(v1).agent.status, 'in_progress', 'kept, not ended');

  const d = await h.callIn(srv.url(h.customerToken({ sub }))); // a new session token, the same customer
  assert.deepEqual(await d.json('resumed'), { type: 'resumed', from: 'connection_lost' });
  const line = await d.json('say');
  assert.equal(line.promptId, 'resume_job_car');
  assert.equal(textOf(line), 'We got cut off. You were telling me about brake repair for your Hyundai Creta. Shall we continue?');
  assert.equal(srv.gateway.parked.size, 0);
  d.send({ type: 'text', text: 'yes' });
  const again = await d.json('say', (m) => m.promptId === 'v1.area', 5000);
  assert.match(textOf(again), /Which area/);
  d.send({ type: 'text', text: 'Indiranagar' });
  const price = await d.json('say', (m) => m.promptId === 'v1.choose', 5000);
  assert.match(textOf(price), /rupees/);
  assert.ok(srv.events.some((e) => e.name === 'call.resumed' && e.data.callId === v1 && e.data.from === 'connection_lost'));
  assert.equal(srv.events.filter((e) => e.name === 'call.started').length, 1, 'the same call.js call, not a new one');
});

test('22a: after 2 minutes the kept call ends as abandoned and its holds go; a later call starts afresh', async (t) => {
  const released = spyHolds(t);
  const srv = await callServer({ options: { resumeMs: 80 } });
  t.after(() => srv.close());
  const sub = `cust-gone-${crypto.randomUUID()}`;
  const c = await h.callIn(srv.url(h.customerToken({ sub })));
  await c.json('say', (m) => m.promptId === 'v1.greet');
  await turns(c, ['My brakes are squeaking'], ['v1.car']);
  const v1 = srv.v1Of(c.all('ready')[0].callId);
  c.close(4000);
  await h.until(() => srv.gateway.parked.size === 1);
  await h.until(() => srv.gateway.parked.size === 0);
  await h.until(() => bookings.savedCall(v1).view.status === 'abandoned');
  assert.ok(released.includes(v1), 'slot holds released');
  const d = await h.callIn(srv.url(h.customerToken({ sub })));
  const greet = await d.json('say');
  assert.equal(greet.promptId, 'v1.greet');
  assert.equal(d.all('resumed').length, 0);
});

test('22a: an anonymous caller cannot resume: the dropped call ends at once', async (t) => {
  const released = spyHolds(t);
  const srv = await callServer();
  t.after(() => srv.close());
  const c = await h.callIn(srv.url(h.customerToken({ sub: `anon-${crypto.randomUUID()}` })));
  await c.json('say', (m) => m.promptId === 'v1.greet');
  await turns(c, ['My brakes are squeaking'], ['v1.car']);
  const v1 = srv.v1Of(c.all('ready')[0].callId);
  c.close(4000);
  await h.until(() => bookings.savedCall(v1).view.status === 'abandoned');
  assert.equal(srv.gateway.parked.size, 0);
  assert.ok(released.includes(v1));
});

test('A hang-up releases the call\'s slot holds too', async (t) => {
  const released = spyHolds(t);
  const srv = await callServer();
  t.after(() => srv.close());
  const c = await h.callIn(srv.url(h.customerToken()));
  await c.json('say', (m) => m.promptId === 'v1.greet');
  const v1 = srv.v1Of(c.all('ready')[0].callId);
  c.send({ type: 'hangup' });
  await c.json('ended');
  await h.until(() => released.includes(v1));
});

/* ---------- 22b: our side drops ---------- */

test('22b: a restart ends calls with server_restart, saved as they were; the same customer calling again is picked up', async (t) => {
  const who = customer();
  const srv1 = await callServer();
  t.after(() => srv1.close()); // closing twice is harmless
  const c = await h.callIn(srv1.url(h.customerToken({ sub: who.id, phone: who.phone })));
  await c.json('say', (m) => m.promptId === 'v1.greet');
  await turns(c, ['My brakes are squeaking', 'Hyundai Creta'], ['v1.car', 'v1.area']);
  const v1 = srv1.v1Of(c.all('ready')[0].callId);
  await srv1.close(); // a deploy
  assert.deepEqual(c.all('ended'), [{ type: 'ended', reason: 'server_restart', caseRef: null }]);
  assert.equal((await c.closed).code, 1001);
  const saved = bookings.savedCall(v1).view;
  assert.equal(saved.status, 'in_progress');
  assert.equal(saved.droppedBy, 'server');

  const srv2 = await callServer(); // after the restart
  t.after(() => srv2.close());
  const d = await h.callIn(srv2.url(h.customerToken({ sub: who.id, phone: who.phone })));
  assert.deepEqual(await d.json('resumed'), { type: 'resumed', from: 'server_restart' });
  const line = await d.json('say');
  assert.equal(textOf(line), 'We got cut off. You were telling me about brake repair for your Hyundai Creta. Shall we continue?');
  d.send({ type: 'text', text: 'yes' });
  await d.json('say', (m) => m.promptId === 'v1.area', 5000);
  d.send({ type: 'text', text: 'Indiranagar' });
  await d.json('say', (m) => m.promptId === 'v1.choose', 5000);
  const v1b = srv2.v1Of(d.all('ready')[0].callId);
  assert.notEqual(v1b, v1);
  const now = bookings.savedCall(v1b).view;
  assert.equal(now.car.name, 'Hyundai Creta');
  assert.equal(now.job.code, 'BRK-SVC');
  assert.equal(bookings.savedCall(v1).view.status, 'abandoned');
  assert.equal(bookings.savedCall(v1).view.resumedAs, v1b);
});

/** A saved call as a crash leaves it: in progress, not in memory. */
function crashedCall(who, { ageMs = 60_000, area = true } = {}) {
  const view = {
    callId: `crashed-${crypto.randomUUID()}`,
    kind: 'booking',
    customer: { id: who.id, name: who.name, phone: who.phone },
    startedAt: Date.now() - ageMs,
    endedAt: null,
    durationSec: 0,
    status: 'in_progress',
    step: area ? 'choose' : 'area',
    languageId: 'en',
    problem: 'My brakes are squeaking',
    summary: null,
    job: { code: 'BRK-SVC', codes: ['BRK-SVC'], name: 'brake repair', kind: 'fixed', where: 'doorstep' },
    car: { name: 'Hyundai Creta', segment: 'suv', known: true, given: true },
    area: area ? { name: 'Indiranagar', zone: 'central', city: 'Bengaluru', known: true, given: true } : null,
    transcript: [{ who: 'caller', text: 'My brakes are squeaking' }],
    followUps: 0,
  };
  bookings.saveCall(view, who.id);
  return view;
}

test('22b: after a crash, a call within 10 minutes picks up the saved call; "yes" goes straight to the price and time', async (t) => {
  const who = customer();
  const old = crashedCall(who);
  const srv = await callServer();
  t.after(() => srv.close());
  const d = await h.callIn(srv.url(h.customerToken({ sub: who.id, phone: who.phone })));
  assert.deepEqual(await d.json('resumed'), { type: 'resumed', from: 'server_restart' });
  assert.equal(textOf(await d.json('say')), 'We got cut off. You were telling me about brake repair for your Hyundai Creta. Shall we continue?');
  d.send({ type: 'text', text: 'yes' });
  const price = await d.json('say', (m) => m.promptId === 'v1.choose', 5000);
  assert.match(textOf(price), /^Brake repair usually costs/);
  assert.equal(bookings.savedCall(old.callId).view.status, 'abandoned');
});

test('22b: "no" to "Shall we continue?" ends the call; a saved call older than 10 minutes is not picked up', async (t) => {
  const srv = await callServer();
  t.after(() => srv.close());
  const who = customer();
  crashedCall(who, { area: false });
  const d = await h.callIn(srv.url(h.customerToken({ sub: who.id, phone: who.phone })));
  await d.json('resumed');
  await d.json('say', (m) => m.promptId === 'resume_job_car');
  d.send({ type: 'text', text: 'no' });
  assert.match(textOf(await d.json('say', (m) => m.promptId === 'goodbye')), /Goodbye/);
  assert.equal((await d.json('ended')).reason, 'abandoned');

  const later = customer();
  crashedCall(later, { ageMs: 11 * 60_000 });
  const e = await h.callIn(srv.url(h.customerToken({ sub: later.id, phone: later.phone })));
  assert.equal((await e.json('say')).promptId, 'v1.greet');
  assert.equal(e.all('resumed').length, 0);
});

/* ---------- 23: one live call per customer ---------- */

test('23: a second call from the same customer ends the first with `replaced` and carries on the same call', async (t) => {
  const srv = await callServer();
  t.after(() => srv.close());
  const sub = `cust-twice-${crypto.randomUUID()}`;
  const a = await h.callIn(srv.url(h.customerToken({ sub })));
  await a.json('say', (m) => m.promptId === 'v1.greet');
  await turns(a, ['My brakes are squeaking'], ['v1.car']);
  const b = await h.callIn(srv.url(h.customerToken({ sub })));
  assert.deepEqual(await a.json('ended'), { type: 'ended', reason: 'replaced', caseRef: null });
  assert.deepEqual(await a.closed, { code: 4409, reason: 'replaced' });
  assert.deepEqual(await b.json('resumed'), { type: 'resumed', from: 'other_device' });
  assert.equal(textOf(await b.json('say')), 'We got cut off. You were telling me about brake repair. Shall we continue?');
  assert.equal(srv.gateway.sessions.size, 1);
  // Someone else's call is never touched.
  const other = await h.callIn(srv.url(h.customerToken()));
  await other.json('say');
  assert.equal(b.all('ended').length, 0);
  assert.equal(srv.gateway.sessions.size, 2);
});

test('23: with a dialogue that cannot be resumed, the older call ends as replaced and the newer one starts afresh', async (t) => {
  const srv = await h.voiceServer({ mouth: null }); // the stub conductor: no pause or resume
  t.after(() => srv.close());
  const sub = `cust-stub-${crypto.randomUUID()}`;
  const a = await h.callIn(srv.url(h.customerToken({ sub })));
  await a.json('say');
  const b = await h.callIn(srv.url(h.customerToken({ sub })));
  assert.equal((await a.json('ended')).reason, 'replaced');
  assert.equal((await a.closed).code, 4409);
  await b.json('say');
  assert.equal(b.all('resumed').length, 0);
  assert.equal(srv.gateway.parked.size, 0);
});
