'use strict';

// V2: waiting for a person at the desk (drill 9).
process.env.ANTHROPIC_API_KEY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTextCall } = require('../server/voice/text-call');
const { createAppMock } = require('../server/voice/app-mock');

const NOW = Date.parse('2026-12-12T06:30:00Z');
const clock = { now: () => NOW, setTimeout, clearTimeout };

async function holding(opts = {}) {
  const mock = createAppMock({ clock, seed: 'demo' });
  const call = createTextCall({ phone: '+919800000001', clock, mock, ...opts });
  await call.start();
  await call.say('my brakes squeak');
  await call.say('I want to speak to an agent');
  assert.equal(call.ofType('handoff').length, 1);
  assert.equal(call.inspect().mode, 'holding');
  return call;
}

const ticketOf = (call) => call.mock.listTickets().find((t) => t.callId === call.callId);

test('drill 9a: waiting ticks say "you\'re next" at position 1, otherwise the position', async () => {
  const call = await holding();
  await call.conductor.onQueue({ type: 'position', position: 2 });
  assert.equal(call.lastSay().promptId, 'to_person', 'a position update alone says nothing');
  await call.conductor.onQueue({ type: 'waiting', position: 1 });
  assert.equal(call.lastText(), "Our team is still busy with another caller. You're next. Please stay on the line.");
  assert.equal(call.lastSay().cache, true);
  await call.conductor.onQueue({ type: 'waiting', position: 3 });
  assert.equal(call.lastText(), "Our team is still busy with other callers. You're number 3 in the queue. Please stay on the line.");
  assert.equal(call.ended(), null);
});

/* ---------- nobody at the desk is free: a statement, not a question ---------- */

/** A clock whose timers run only when the test moves time on. */
function manualClock() {
  let t = NOW;
  const timers = new Set();
  return {
    now: () => t,
    setTimeout(fn, ms) {
      const h = { at: t + ms, fn };
      timers.add(h);
      return h;
    },
    clearTimeout(h) {
      timers.delete(h);
    },
    advance(ms) {
      t += ms;
      for (const h of [...timers].sort((a, b) => a.at - b.at)) {
        if (h.at > t) continue;
        timers.delete(h);
        h.fn();
      }
    },
  };
}

/** Wait for every turn and queue event the conductor has lined up. */
const settle = async (call) => {
  for (let i = 0; i < 5; i++) await call.conductor.chain;
};

/** The order of the app's ticket updates and the conductor's actions, in one list. */
function trace(call) {
  const log = [];
  const set = call.mock.setHandoffState;
  call.mock.setHandoffState = (arg) => {
    log.push(`app:${arg.state}`);
    return set(arg);
  };
  return log;
}

test('drill 9b: the wait limit is reached → "sorry for the long wait … we\'ll call you back", ticket callback, end', async () => {
  const call = await holding();
  const log = trace(call);
  const before = call.actions.length;
  await call.conductor.onQueue({ type: 'callback_offer', reason: 'timeout' });
  for (const a of call.actions.slice(before)) if (['say', 'handoff_cancel', 'ended'].includes(a.type)) log.push(a.type === 'say' ? `say:${a.promptId}` : a.type);
  assert.equal(call.lastText(), "Sorry for the long wait. Our team is still busy. We'll call you back on this number as soon as someone is free. Thank you for calling CarFix. Goodbye.");
  assert.equal(call.lastSay().promptId, 'callback_later_busy+goodbye');
  assert.equal(ticketOf(call).state, 'callback');
  assert.deepEqual(call.ofType('handoff_cancel'), [{ type: 'handoff_cancel', reason: 'callback' }]);
  assert.equal(call.ended().reason, 'callback');
  // Say after commit: the ticket is a callback before the caller hears the promise.
  assert.deepEqual(log, ['app:callback', 'handoff_cancel', 'say:callback_later_busy+goodbye', 'ended']);
  assert.ok(!call.texts().some((t) => t.includes('?') && /call you back/.test(t)), 'no question about a callback');
});

test('drill 9c: no desk signed in → "our team isn\'t available right now … we\'ll call you back", ticket callback, end', async () => {
  const call = await holding();
  await call.conductor.onQueue({ type: 'callback_offer', reason: 'no_desk' });
  assert.equal(call.lastText(), "Our team isn't available right now. We'll call you back on this number as soon as someone is free. Thank you for calling CarFix. Goodbye.");
  assert.equal(ticketOf(call).state, 'callback');
  assert.deepEqual(call.ofType('handoff_cancel'), [{ type: 'handoff_cancel', reason: 'callback' }]);
  assert.equal(call.ended().reason, 'callback');
  const n = call.says().length;
  await call.say('yes please');
  assert.equal(call.says().length, n, 'nothing to answer: the call has ended');
});

test('drill 9d: no number for the caller → no promise: "please call us again later", ticket missed', async () => {
  for (const reason of ['timeout', 'no_desk']) {
    const call = await holding({ phone: null });
    assert.equal(call.customer, null);
    await call.conductor.onQueue({ type: 'callback_offer', reason });
    assert.equal(call.lastText(), "I'm sorry nobody can take your call right now. Please call us again later. Thank you for calling CarFix. Goodbye.");
    assert.equal(ticketOf(call).state, 'missed');
    assert.deepEqual(call.ofType('handoff_cancel'), [{ type: 'handoff_cancel', reason: 'no_desk' }]);
    assert.equal(call.ended().reason, 'no_desk');
    assert.ok(!call.texts().some((t) => /call you back/.test(t)), reason);
  }
});

test('drill 9d2: if the app cannot record the callback, nothing is promised', async () => {
  const call = await holding();
  call.mock.failNext('setHandoffState', 'unavailable');
  await call.conductor.onQueue({ type: 'callback_offer', reason: 'timeout' });
  assert.equal(call.lastSay().promptId, 'no_desk_sorry+goodbye');
  assert.equal(ticketOf(call).state, 'missed');
  assert.equal(call.ended().reason, 'no_desk');
});

/* ---------- nobody signed in at the moment of the handoff ---------- */

async function noDeskCall(opts = {}) {
  const mock = createAppMock({ clock: opts.clock || clock, seed: 'demo' });
  const call = createTextCall({ phone: '+919800000001', clock, mock, desksOnline: 0, ...opts });
  await call.start();
  return call;
}

test('drill 9g: "1998 Contessa" with no desk online → no "stay on the line", the callback statement, a callback ticket', async () => {
  const call = await noDeskCall();
  await call.say("my car won't start");
  await call.say('1998 Contessa');
  assert.equal(
    call.lastText(),
    "I don't have a price for that in my list. Our team isn't available right now. We'll call you back on this number as soon as someone is free. Thank you for calling CarFix. Goodbye.",
  );
  assert.ok(!call.texts().some((t) => /stay on the line/.test(t)));
  const t = ticketOf(call);
  assert.equal(t.kind, 'not_found');
  assert.equal(t.triggerPhrase, '1998 Contessa');
  assert.equal(t.state, 'callback');
  assert.equal(call.ofType('handoff').length, 0, 'no wait, so nothing for the session\'s queue');
  assert.equal(call.ended().reason, 'callback');
  assert.equal(call.events('call.handoff.queued')[0].data.state, 'callback');
});

test('drill 9h: an emergency with no desk online → the safety line first, then the statement; urgent ticket', async () => {
  const call = await noDeskCall();
  await call.say('my car is on fire');
  const texts = call.texts();
  assert.equal(texts[texts.length - 2], 'If anyone is hurt, or there is fire or smoke, move away from the car and call 112 now.');
  assert.equal(texts[texts.length - 1], "Our team isn't available right now. We'll call you back on this number as soon as someone is free. Thank you for calling CarFix. Goodbye.");
  const t = ticketOf(call);
  assert.equal(t.kind, 'emergency');
  assert.equal(t.urgent, true);
  assert.equal(t.state, 'callback');
  assert.equal(call.ended().reason, 'callback');
});

test('drill 9i: an emergency with no desk and no number → safety line, "please call us again later", ticket missed', async () => {
  const call = await noDeskCall({ phone: null });
  await call.say('there has been an accident');
  assert.deepEqual(call.says().slice(-2).map((s) => s.promptId), ['safety', 'no_desk_sorry+goodbye']);
  assert.equal(ticketOf(call).state, 'missed');
  assert.equal(call.ended().reason, 'no_desk');
});

test('drill 9j: with playback acks, the statement waits until the safety line has played to the end', async () => {
  const call = await noDeskCall({ playbackAcks: true });
  await call.say('my car is on fire');
  const safety = call.lastSay();
  assert.equal(safety.promptId, 'safety');
  assert.equal(call.ended(), null, 'still on the line while the safety line plays');
  assert.equal(ticketOf(call).state, 'callback', 'the ticket is recorded at once');
  call.played(safety);
  await settle(call);
  assert.equal(call.lastSay().promptId, 'callback_later+goodbye');
  assert.equal(call.ended().reason, 'callback');
});

test('drill 9k: desksOnline absent or failing means "unknown": the usual wait', async () => {
  for (const desksOnline of [undefined, () => { throw new Error('no count'); }]) {
    const call = await noDeskCall({ desksOnline });
    await call.say('I want to speak to an agent');
    assert.equal(call.lastText(), "I'll connect you to a person on our team. Please stay on the line.");
    assert.equal(call.ofType('handoff').length, 1);
  }
  const call = await noDeskCall({ desksOnline: 0 });
  call.setDesks(2);
  await call.say('I want to speak to an agent');
  assert.equal(call.ofType('handoff').length, 1, 'counted at the moment of the handoff');
});

/* ---------- a queue line never cuts off what the caller is hearing ---------- */

test('drill 9l: a waiting tick waits for the line that is playing to end', async () => {
  const call = await holding({ playbackAcks: true });
  const connecting = call.lastSay();
  assert.equal(connecting.promptId, 'to_person');
  await call.conductor.onQueue({ type: 'waiting', position: 2 });
  assert.equal(call.lastSay(), connecting, 'held while "stay on the line" plays');
  call.played(connecting);
  await settle(call);
  assert.equal(call.lastSay().promptId, 'still_waiting_pos');
});

test('drill 9m: the callback statement waits for the current line, then is said; an interruption counts as the end', async () => {
  const call = await holding({ playbackAcks: true });
  const connecting = call.lastSay();
  await call.conductor.onQueue({ type: 'callback_offer', reason: 'timeout' });
  assert.equal(call.ended(), null);
  assert.equal(ticketOf(call).state, 'queued', 'nothing decided until the caller can hear it');
  await call.conductor.onQueue({ type: 'waiting', position: 1 }); // never replaces the held statement
  call.played(connecting, { interruptAt: 1 });
  await settle(call);
  assert.equal(call.lastSay().promptId, 'callback_later_busy+goodbye');
  assert.equal(call.says().filter((s) => s.promptId.startsWith('still_waiting')).length, 0);
  assert.equal(call.ended().reason, 'callback');
});

test('drill 9n: a client that never reports playback gets the line after about 9 seconds', async () => {
  const manual = manualClock();
  const mock = createAppMock({ clock: manual, seed: 'demo' });
  const call = createTextCall({ phone: '+919800000001', clock: manual, mock, playbackAcks: true });
  await call.start();
  await call.say('I want to speak to an agent');
  const n = call.says().length;
  await call.conductor.onQueue({ type: 'waiting', position: 1 });
  manual.advance(8000);
  await settle(call);
  assert.equal(call.says().length, n);
  manual.advance(1500);
  await settle(call);
  assert.equal(call.lastSay().promptId, 'still_waiting_next');
});

test('drill 9o: "connected" is never delayed, and a held line is dropped', async () => {
  const call = await holding({ playbackAcks: true });
  const connecting = call.lastSay();
  await call.conductor.onQueue({ type: 'waiting', position: 1 });
  await call.conductor.onQueue({ type: 'connected', deskUser: 'asha@carfix' });
  assert.equal(call.lastText(), "You're connected.");
  call.played(connecting);
  call.played(call.lastSay());
  await settle(call);
  assert.equal(call.says().filter((s) => s.promptId === 'still_waiting_next').length, 0);
  assert.equal(call.inspect().mode, 'with_person');
});

test('drill 9p: without playback acks, a queue line is said at once', async () => {
  const call = await holding({ playbackAcks: false });
  await call.conductor.onQueue({ type: 'waiting', position: 1 });
  assert.equal(call.lastSay().promptId, 'still_waiting_next');
});

test('hanging up while a callback statement waits for playback leaves the ticket missed', async () => {
  const call = await holding({ playbackAcks: true });
  await call.conductor.onQueue({ type: 'callback_offer', reason: 'no_desk' });
  await call.conductor.end('caller_hung_up');
  assert.equal(ticketOf(call).state, 'missed');
  assert.equal(call.ended().reason, 'caller_hung_up');
});

test('drill 9e: connected → "you\'re connected", with_person, then the conductor only records', async () => {
  const call = await holding();
  await call.conductor.onQueue({ type: 'connected', deskUser: 'asha@carfix' });
  assert.equal(call.lastText(), "You're connected.");
  assert.equal(call.ofType('state').slice(-1)[0].value, 'with_person');
  assert.equal(ticketOf(call).state, 'connected');
  assert.equal(call.events('call.handoff.connected')[0].data.deskUser, 'asha@carfix');
  const saysBefore = call.says().length;
  await call.say('hello, yes my brakes are squeaking and there is smoke');
  await call.conductor.onSilence(1);
  await call.conductor.onSilence(3);
  call.conductor.onPartial({ text: 'fire fire', turnSeq: 99 });
  assert.equal(call.says().length, saysBefore, 'the conductor is silent while a person talks');
  assert.equal(call.ofType('handoff').length, 1);
  assert.equal(call.events('call.urgency.suspected').length, 0);
  assert.ok(call.events('call.turn.final').some((e) => e.data.text.startsWith('hello, yes my brakes')));
  assert.ok(call.inspect().transcript.some((t) => t.who === 'caller' && t.text.startsWith('hello, yes my brakes')));
  await call.conductor.onQueue({ type: 'desk_ended' });
  assert.equal(call.ended().reason, 'desk_ended');
  assert.equal(ticketOf(call).state, 'ended');
});

test('drill 9f: an emergency said while holding makes the ticket urgent', async () => {
  const call = await holding();
  await call.say('wait, now there is smoke coming from the bonnet');
  const handoffs = call.ofType('handoff');
  assert.equal(handoffs.length, 2);
  assert.equal(handoffs[1].ticket.ticketId, handoffs[0].ticket.ticketId, 'the same ticket, updated');
  assert.equal(handoffs[1].ticket.urgent, true);
  assert.equal(handoffs[1].ticket.kind, 'emergency');
  const t = ticketOf(call);
  assert.equal(t.urgent, true);
  assert.equal(t.position, 1);
  const texts = call.texts();
  assert.equal(texts[texts.length - 2], 'If anyone is hurt, or there is fire or smoke, move away from the car and call 112 now.');
  assert.equal(texts[texts.length - 1], "I've told our team it's urgent. Please stay on the line.");
  assert.ok(call.events('call.urgency.confirmed').length >= 1);
  assert.equal(call.ended(), null);
});

test('an urgent ticket goes ahead of earlier calls in the queue', async () => {
  const mock = createAppMock({ clock, seed: 'demo' });
  const first = createTextCall({ phone: '+919800000001', clock, mock });
  await first.start();
  await first.say('connect me to an agent');
  const second = createTextCall({ phone: '+919800000003', clock, mock });
  await second.start();
  await second.say('my car caught fire');
  const order = mock.listTickets().filter((t) => t.state === 'queued').sort((a, b) => a.position - b.position);
  assert.deepEqual(order.map((t) => t.callId), [second.callId, first.callId]);
});

test('"never mind, I\'ll call later" while waiting cancels the wait politely', async () => {
  const call = await holding();
  await call.say("never mind, I'll call later");
  assert.equal(call.lastText(), "Okay, I've taken you out of the queue. Thank you for calling CarFix. Goodbye.");
  assert.equal(call.ended().reason, 'caller_cancelled');
  assert.equal(ticketOf(call).state, 'ended');
  assert.deepEqual(call.ofType('handoff_cancel'), [{ type: 'handoff_cancel', reason: 'caller_cancelled' }]);
});

test('anything else said while waiting gets a reassurance, and silence is ignored', async () => {
  const call = await holding();
  await call.say('how long will this take?');
  assert.equal(call.lastText(), "You're in the queue for a person on our team. Please stay on the line.");
  const n = call.says().length;
  await call.conductor.onSilence(3);
  assert.equal(call.says().length, n);
  assert.equal(call.ended(), null);
});

test('hanging up while waiting leaves the ticket as missed (call back)', async () => {
  const call = await holding();
  await call.conductor.end('caller_hung_up');
  assert.equal(call.ended().reason, 'caller_hung_up');
  assert.equal(ticketOf(call).state, 'missed');
});

test('the desk ticket carries the packet: trigger, language, symptoms, last question', async () => {
  const call = await holding();
  const t = ticketOf(call);
  assert.equal(t.kind, 'wants_human');
  assert.equal(t.triggerPhrase, 'I want to speak to an agent');
  assert.equal(t.lang, 'en');
  assert.deepEqual(t.symptoms.map((s) => s.jobCode), ['BRK-SVC']);
  assert.equal(t.lastQuestion, 'Which car is it, and which year?');
  assert.ok(t.transcript.length >= 4);
});
