'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeClock } = require('./voice-helpers');
const { createQueue } = require('../server/voice/queue');

const tick = () => new Promise((r) => setImmediate(r)); // lets microtasks (the no-desk offer) run

function setup(timings) {
  const clock = fakeClock();
  const q = createQueue({ clock, timings });
  const events = {};
  const add = (name, ticket = {}) => {
    events[name] = [];
    const r = q.enqueue({ kind: 'wants_human', lang: 'en', callId: `call-${name}`, packet: { name }, ...ticket }, (e) => events[name].push(e));
    return r;
  };
  return { clock, q, events, add };
}

test('First come, first served, with positions', () => {
  const { q, add } = setup();
  q.deskOnline('asha');
  const a = add('a');
  const b = add('b');
  const c = add('c');
  assert.deepEqual([a.position, b.position, c.position], [1, 2, 3]);
  assert.equal(a.desksOnline, 1);
  assert.deepEqual(q.list().map((t) => t.position), [1, 2, 3]);
  assert.equal(q.offerFor('asha').ticketId, a.ticketId);
  assert.deepEqual(q.offerFor('asha').packet, { name: 'a' });
});

test('An urgent ticket goes first and the others hear they moved', () => {
  const { q, add, events } = setup();
  q.deskOnline('asha');
  add('a');
  add('b');
  const u = add('u', { kind: 'emergency', urgent: true });
  assert.equal(u.position, 1);
  assert.deepEqual(events.a, [{ type: 'position', position: 2 }]);
  assert.deepEqual(events.b, [{ type: 'position', position: 3 }]);
  assert.equal(q.list()[0].ticketId, u.ticketId);
  assert.equal(q.list()[0].urgent, true);
  // A second urgent ticket waits behind the first one, but ahead of the rest.
  const u2 = add('u2', { urgent: true });
  assert.equal(u2.position, 2);
});

test('A waiting line every 20 seconds, and the callback after 20 minutes, once', () => {
  const { clock, q, add, events } = setup();
  q.deskOnline('asha');
  add('a');
  clock.advance(19_999);
  assert.equal(events.a.length, 0);
  clock.advance(1);
  assert.deepEqual(events.a, [{ type: 'waiting', position: 1 }]);
  clock.advance(20 * 60_000 - 20_001); // one millisecond short of 20 minutes
  assert.equal(events.a.filter((e) => e.type === 'callback_offer').length, 0);
  assert.equal(events.a.length, 59); // a waiting line every 20 s
  clock.advance(1);
  assert.deepEqual(events.a.find((e) => e.type === 'callback_offer'), { type: 'callback_offer', reason: 'timeout' });
  clock.advance(10 * 60_000);
  assert.equal(events.a.filter((e) => e.type === 'callback_offer').length, 1);
});

test('Hold timings come from CARFIX_HOLD_MAX_MIN and CARFIX_HOLD_TICK_SEC, with 20 and 20 as defaults', () => {
  const { holdTimingsFromEnv, DEFAULT_TIMINGS } = require('../server/voice/queue');
  assert.deepEqual(DEFAULT_TIMINGS, { waitingTickMs: 20_000, callbackAfterMs: 1_200_000 });
  assert.deepEqual(holdTimingsFromEnv({}), { callbackAfterMs: 1_200_000, waitingTickMs: 20_000 });
  assert.deepEqual(holdTimingsFromEnv({ CARFIX_HOLD_MAX_MIN: '5', CARFIX_HOLD_TICK_SEC: '30' }), { callbackAfterMs: 300_000, waitingTickMs: 30_000 });
  assert.deepEqual(holdTimingsFromEnv({ CARFIX_HOLD_MAX_MIN: '0.5', CARFIX_HOLD_TICK_SEC: ' 2.5 ' }), { callbackAfterMs: 30_000, waitingTickMs: 2_500 });
  for (const bad of ['0', '-3', 'soon', '']) {
    assert.deepEqual(holdTimingsFromEnv({ CARFIX_HOLD_MAX_MIN: bad, CARFIX_HOLD_TICK_SEC: bad }), { callbackAfterMs: 1_200_000, waitingTickMs: 20_000 }, bad);
  }
  const clock = fakeClock();
  const q = createQueue({ clock, timings: holdTimingsFromEnv({ CARFIX_HOLD_MAX_MIN: '1', CARFIX_HOLD_TICK_SEC: '15' }) });
  assert.deepEqual(q.timings, { waitingTickMs: 15_000, callbackAfterMs: 60_000 });
  q.deskOnline('asha');
  const seen = [];
  q.enqueue({ kind: 'unsure' }, (e) => seen.push(e.type));
  clock.advance(60_000);
  assert.deepEqual(seen, ['waiting', 'waiting', 'waiting', 'callback_offer', 'waiting']);
});

test('Timings can be changed', () => {
  const { clock, q, add, events } = setup({ waitingTickMs: 1000, callbackAfterMs: 2500 });
  q.deskOnline('asha');
  add('a');
  clock.advance(2500);
  assert.deepEqual(events.a.map((e) => e.type), ['waiting', 'waiting', 'callback_offer']);
});

test('With no desk online, the callback is offered at once', async () => {
  const { q, add, events } = setup();
  const a = add('a');
  assert.equal(a.desksOnline, 0);
  assert.equal(events.a.length, 0); // after enqueue returns, not inside it
  await tick();
  assert.deepEqual(events.a, [{ type: 'callback_offer', reason: 'no_desk' }]);
  assert.equal(q.list()[0].state, 'waiting'); // still in the queue in case a desk signs in
});

test('Accept connects the caller; one desk user is on one call at a time', () => {
  const { clock, q, add, events } = setup();
  q.deskOnline('asha');
  const a = add('a');
  const b = add('b');
  clock.advance(5000);
  assert.deepEqual(q.accept('nope', 'asha'), { ok: false, error: 'no_such_ticket' });
  assert.deepEqual(q.accept(a.ticketId, 'ravi'), { ok: false, error: 'desk_offline' });
  const r = q.accept(a.ticketId, 'asha');
  assert.equal(r.ok, true);
  assert.equal(r.ticket.waitedMs, 5000);
  assert.deepEqual(events.a, [{ type: 'connected', deskUser: 'asha' }]);
  assert.deepEqual(events.b, [{ type: 'position', position: 1 }]);
  assert.deepEqual(q.accept(b.ticketId, 'asha'), { ok: false, error: 'desk_busy' });
  assert.deepEqual(q.accept(a.ticketId, 'asha'), { ok: false, error: 'desk_busy' });
  assert.equal(q.offerFor('asha'), null);
  // No more waiting lines once connected.
  clock.advance(100_000);
  assert.equal(events.a.length, 1);
});

test('End frees the desk and tells the caller', () => {
  const { q, add, events } = setup();
  q.deskOnline('asha');
  const a = add('a');
  const b = add('b');
  assert.deepEqual(q.end(a.ticketId), { ok: false, error: 'not_connected' });
  q.accept(a.ticketId, 'asha');
  assert.equal(q.end(a.ticketId).ok, true);
  assert.deepEqual(events.a.at(-1), { type: 'desk_ended' });
  assert.equal(q.get(a.ticketId).state, 'ended');
  assert.equal(q.offerFor('asha').ticketId, b.ticketId);
  assert.equal(q.accept(b.ticketId, 'asha').ok, true);
});

test('A caller who hangs up while waiting stays on the list as missed', () => {
  const { q, add, events } = setup();
  q.deskOnline('asha');
  const a = add('a');
  add('b');
  assert.equal(q.abandon(a.ticketId).ok, true);
  assert.equal(q.get(a.ticketId).state, 'missed');
  assert.deepEqual(events.b, [{ type: 'position', position: 1 }]);
  const list = q.list();
  assert.deepEqual(list.map((t) => t.state), ['waiting', 'missed']);
  assert.equal(q.abandon(a.ticketId).ok, false);
});

test('A caller who hangs up during the call ends it and frees the desk', () => {
  const { q, add } = setup();
  q.deskOnline('asha');
  const a = add('a');
  q.accept(a.ticketId, 'asha');
  assert.equal(q.abandon(a.ticketId).ok, true);
  assert.equal(q.get(a.ticketId).state, 'ended');
  const b = add('b');
  assert.equal(q.accept(b.ticketId, 'asha').ok, true);
});

test('A callback leaves the queue and stops the timers', () => {
  const { clock, q, add, events } = setup();
  q.deskOnline('asha');
  const a = add('a');
  add('b');
  assert.equal(q.cancel(a.ticketId, 'callback').ok, true);
  assert.equal(q.get(a.ticketId).state, 'callback');
  assert.deepEqual(events.b, [{ type: 'position', position: 1 }]);
  clock.advance(200_000);
  assert.equal(events.a.length, 0);
});

test('A desk that drops off sends its caller back to the front of the queue', async () => {
  const { q, add, events } = setup();
  q.deskOnline('asha');
  q.deskOnline('ravi');
  const a = add('a');
  const b = add('b');
  q.accept(a.ticketId, 'asha');
  q.deskOffline('asha');
  assert.deepEqual(events.a.at(-1), { type: 'waiting', position: 1, reason: 'desk_lost' });
  assert.deepEqual(events.b.at(-1), { type: 'position', position: 2 });
  assert.equal(q.offerFor('ravi').ticketId, a.ticketId);
  // The last desk leaves: everyone waiting is offered a callback.
  q.deskOffline('ravi');
  assert.deepEqual(events.a.at(-1), { type: 'callback_offer', reason: 'no_desk' });
  assert.deepEqual(events.b.at(-1), { type: 'callback_offer', reason: 'no_desk' });
  await tick();
});

test('A requeue keeps the 20-minute limit counted from the first enqueue', () => {
  const { clock, q, add, events } = setup();
  q.deskOnline('asha');
  const a = add('a');
  clock.advance(15 * 60_000);
  q.accept(a.ticketId, 'asha');
  q.requeue(a.ticketId);
  clock.advance(5 * 60_000 - 1);
  assert.equal(events.a.filter((e) => e.type === 'callback_offer').length, 0);
  clock.advance(1);
  assert.deepEqual(events.a.find((e) => e.type === 'callback_offer'), { type: 'callback_offer', reason: 'timeout' });
});

test('An update makes a waiting ticket urgent: it moves ahead, and urgency never goes back down', () => {
  const { q, add, events } = setup();
  q.deskOnline('asha');
  const a = add('a');
  const b = add('b');
  const r = q.update(b.ticketId, { kind: 'emergency', urgent: true, packet: { fire: true } });
  assert.equal(r.ok, true);
  assert.equal(r.promoted, true);
  assert.deepEqual(events.b.at(-1), { type: 'position', position: 1 });
  assert.deepEqual(events.a.at(-1), { type: 'position', position: 2 });
  assert.equal(q.offerFor('asha').ticketId, b.ticketId);
  assert.deepEqual(q.offerFor('asha').packet, { fire: true });
  assert.equal(q.list()[0].kind, 'emergency');
  assert.equal(q.update(b.ticketId, { urgent: false }).ticket.urgent, true);
  assert.equal(q.update(b.ticketId, { urgent: true }).promoted, false);
  q.cancel(a.ticketId, 'callback');
  assert.deepEqual(q.update(a.ticketId, { urgent: true }), { ok: false, error: 'closed' });
});

test('A ticket\'s version goes up only when an update changes it, so the desk is offered it again', () => {
  const { q, add } = setup();
  q.deskOnline('asha');
  const a = add('a');
  assert.equal(q.get(a.ticketId).version, 1);
  const packet = q.get(a.ticketId).packet;
  q.update(a.ticketId, { kind: 'wants_human', urgent: false, packet });
  assert.equal(q.get(a.ticketId).version, 1, 'nothing changed');
  q.update(a.ticketId, { kind: 'emergency', urgent: true, packet: { fire: true } });
  assert.equal(q.offerFor('asha').version, 2);
  assert.equal(q.offerFor('asha').urgent, true);
  q.update(a.ticketId, { urgent: true });
  assert.equal(q.get(a.ticketId).version, 2);
});

test('Subscribers hear about every change', () => {
  const { q, add } = setup();
  let changes = 0;
  const stop = q.subscribe(() => changes++);
  q.deskOnline('asha');
  const a = add('a');
  q.accept(a.ticketId, 'asha');
  q.end(a.ticketId);
  assert.equal(changes, 4);
  stop();
  add('b');
  assert.equal(changes, 4);
  q.close();
});
