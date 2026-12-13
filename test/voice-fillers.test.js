'use strict';

// Fillers on the voice socket: the caller never waits in silence (call-conductor's startGapFill).

const test = require('node:test');
const assert = require('node:assert/strict');
const { call } = require('./helpers');
const config = require('../server/config');
const rules = require('../server/rules');
const P = require('../server/voice/prompts');
const { createCallConductor } = require('../server/voice/call-conductor');

/** Timers the test fires by hand. */
function handClock() {
  let id = 0;
  const due = new Map();
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => (due.set(++id, { fn, ms }), id),
    clearTimeout: (t) => due.delete(t),
    pending: () => [...due.values()],
    fire() {
      const [[t, { fn }]] = due;
      due.delete(t);
      fn();
    },
  };
}

function conductor(callImpl, clock) {
  const sent = [];
  const fakeBookings = { saveCall() {}, getCustomer: () => null, publicCustomer: () => null };
  const c = createCallConductor({ session: { lang: 'en' }, emit: (m) => sent.push(m), clock, call: callImpl, bookings: fakeBookings, rules });
  return { c, says: () => sent.filter((m) => m.type === 'say'), events: () => sent.filter((m) => m.type === 'event').map((m) => m.name) };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const fillersOf = (says) => says.filter((m) => m.promptId === 'v1.thinking_ack');

const slowCall = (gate) => ({ ...call, handleTurn: async (...a) => (await gate.wait(), call.handleTurn(...a)) });
function gate() {
  let open = null;
  const g = { wait: () => new Promise((r) => (open = r)), letGo: () => open && open() };
  return g;
}

test('A late reply: one filler at 1.8 s, one "still checking" 4 s later, no more, and the reply after them', async () => {
  const g = gate();
  const clock = handClock();
  const { c, says, events } = conductor(slowCall(g), clock);
  await c.start();
  const pending = c.onFinal({ text: 'my AC is not cooling', source: 'stt' });
  await tick();
  assert.equal(fillersOf(says()).length, 0, 'never at once');
  assert.equal(clock.pending()[0].ms, 1800);
  clock.fire();
  assert.equal(clock.pending()[0].ms, 4000);
  clock.fire();
  assert.equal(clock.pending().length, 0, 'one "still" line at most');
  const fillers = fillersOf(says());
  assert.deepEqual(fillers.map((m) => m.clauses[0].text), [P.text('filler_1', 'en'), P.text('still_1', 'en')]);
  assert.ok(fillers.every((m) => m.genId === fillers[0].genId && m.cache === true));
  assert.deepEqual(fillers.map((m) => m.clauses[0].clauseId), [0, 1]);
  assert.equal(events().filter((n) => n === 'call.filler').length, 2);
  g.letGo();
  await pending;
  const reply = says().at(-1);
  assert.equal(reply.genId, fillers[0].genId, 'the reply plays after the fillers');
  assert.equal(reply.clauses[0].clauseId, 2);
  await c.end();
});

test('A reply in time has no filler; the next late turn hears the next filler in the rotation', async () => {
  const clock = handClock();
  const { c, says } = conductor(call, clock);
  await c.start();
  await c.onFinal({ text: 'my brakes are squeaking', source: 'stt' });
  assert.equal(fillersOf(says()).length, 0);
  assert.equal(clock.pending().length, 0, 'the reply cleared the timer');
  await c.end();

  const g = gate();
  const late = conductor(slowCall(g), clock);
  await late.c.start();
  for (const text of ['my brakes are squeaking', 'Swift']) {
    const p = late.c.onFinal({ text, source: 'stt' });
    await tick();
    clock.fire();
    g.letGo();
    await p;
  }
  assert.deepEqual(fillersOf(late.says()).map((m) => m.clauses[0].text), [P.text('filler_1', 'en'), P.text('filler_2', 'en')]);
  await late.c.end();
});

test('The caller talking over a filler stops the fillers for that turn; CARFIX_THINKING_ACK off says none', async () => {
  const g = gate();
  const clock = handClock();
  const { c, says } = conductor(slowCall(g), clock);
  await c.start();
  const pending = c.onFinal({ text: 'my brakes are squeaking', source: 'stt' });
  await tick();
  clock.fire();
  const [first] = fillersOf(says());
  c.onPlayback({ genId: first.genId, clauseId: 0, state: 'interrupted' });
  assert.equal(clock.pending().length, 0);
  g.letGo();
  await pending;
  assert.equal(fillersOf(says()).length, 1);
  await c.end();

  const saved = config.thinkingAck;
  config.thinkingAck = false;
  try {
    const off = conductor(slowCall(g), handClock());
    await off.c.start();
    const p = off.c.onFinal({ text: 'my brakes are squeaking', source: 'stt' });
    await tick();
    g.letGo();
    await p;
    assert.equal(fillersOf(off.says()).length, 0);
    await off.c.end();
  } finally {
    config.thinkingAck = saved;
  }
});

test('Every filler exists in all five languages and is short', () => {
  for (const id of ['filler_1', 'filler_2', 'filler_3', 'filler_4', 'filler_5', 'still_1', 'still_2', 'still_3']) {
    for (const lang of ['en', 'hi', 'kn', 'ta', 'te']) {
      const t = P.text(id, lang);
      assert.ok(t && t.length < 45, `${id} ${lang}: ${t}`);
      if (lang !== 'en') assert.notEqual(t, P.text(id, 'en'), `${id} ${lang} is translated`);
    }
  }
});

test('A caller talking again (a partial) stops fillers that have not started yet', async () => {
  let letGo = null;
  const slowCall = { ...call, willAskClaude: () => false, handleTurn: async (...a) => (await new Promise((r) => (letGo = r)), call.handleTurn(...a)) };
  const clock = handClock();
  const { c, says } = conductor(slowCall, clock);
  await c.start();
  const pending = c.onFinal({ text: 'my brakes are squeaking', source: 'stt' });
  await tick();
  assert.equal(clock.pending().length, 1, 'a filler is due at 700 ms');
  c.onPartial({ text: 'and also', lang: 'en' });
  assert.equal(clock.pending().length, 0, 'never over the caller');
  letGo();
  await pending;
  assert.equal(fillersOf(says()).length, 0);
  await c.end();
});
