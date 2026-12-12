'use strict';

// The voice socket on the real server (server/index.js): sign-in on
// POST /api/voice/sessions, and calls that run V1's call.js over the socket,
// with no keys and an in-memory database.

const test = require('node:test');
const assert = require('node:assert/strict');
const { bookings, customer } = require('./helpers');
const h = require('./voice-helpers');
const config = require('../server/config');
const token = require('../server/voice/token');
const { start, server, voice } = require('../server/index');

let base;
test.before(async () => {
  const s = await start(0);
  base = `http://127.0.0.1:${s.address().port}`;
});
test.after(() => {
  voice.gateway.close();
  server.close();
});

const STAFF = { 'x-staff-pass': 'test-pass' };
const post = (body, headers = {}) =>
  fetch(`${base}/api/voice/sessions`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const claimsOf = (session) => token.verify(session.token);

/** Say each line once the previous reply has come; resolves with the `ended` message. */
async function typeCall(c, lines) {
  await c.json('say');
  for (const text of lines) {
    c.send({ type: 'text', text });
    await c.json('final', (m) => m.text === text);
  }
  return c.json('ended', undefined, 5000);
}

test('A signed-in customer books a visit by typing over the socket, and every screen sees the call', async () => {
  const me = customer();
  const res = await post({ role: 'customer', lang: 'en' }, { 'x-customer-token': me.token });
  assert.equal(res.status, 200);
  const session = await res.json();
  assert.deepEqual(Object.keys(session).sort(), ['expiresAt', 'sessionId', 'token', 'wsUrl']);
  const claims = claimsOf(session);
  assert.equal(claims.sub, me.customer.id);
  assert.equal(claims.phone, me.customer.phone);
  assert.equal(claims.direction, 'inbound');

  const c = await h.callIn(session.wsUrl);
  assert.equal((await c.json('lane')).value, 'browser-voice'); // no Sarvam key: the browser speaks
  // Booked, then "Is there anything else?", then the goodbye.
  const ended = await typeCall(c, ['my brakes are squeaking', 'Creta', 'Koramangala', 'yes', 'no thanks']);
  assert.equal(ended.reason, 'booked');
  assert.match(ended.caseRef, /^CF\d+/);
  assert.match(c.all('say').at(-2).clauses.map((cl) => cl.text).join(' '), new RegExp(`${ended.caseRef}.*Is there anything else`));
  assert.match(c.all('say').at(-1).clauses.map((cl) => cl.text).join(' '), /Goodbye/);
  assert.equal((await c.closed).code, 1000);

  const booking = bookings.getBooking(ended.caseRef);
  assert.equal(booking.status, 'booked');
  assert.equal(booking.customer.id, me.customer.id);
  // The desk's call list has it, saved by the same path as /api/call/*.
  const desk = await (await fetch(`${base}/api/desk`, { headers: STAFF })).json();
  const saved = desk.calls.find((x) => x.booking && x.booking.id === ended.caseRef);
  assert.equal(saved.status, 'booked');
  assert.equal(saved.customer.id, me.customer.id);
});

test('An anonymous caller may call; dev-only inputs are ignored in production', async () => {
  const anon = await (await post({ lang: 'kn' })).json();
  const claims = claimsOf(anon);
  assert.match(claims.sub, /^anon-[0-9a-f]{16}$/);
  assert.equal(claims.phone, undefined);
  assert.equal(claims.lang, 'kn');

  const dev = claimsOf(await (await post({ lang: 'en', phone: '+91 98000 00001' })).json());
  assert.equal(dev.phone, '+919800000001'); // allowed while building

  const before = { env: process.env.NODE_ENV, dev: process.env.VOICE_DEV_TOKENS };
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.VOICE_DEV_TOKENS;
    const prod = claimsOf(await (await post({ lang: 'en', phone: '+919800000001', direction: 'outbound', visitId: 'v-1' })).json());
    assert.equal(prod.phone, undefined);
    assert.equal(prod.direction, 'inbound');
    assert.equal(prod.visitId, undefined);
  } finally {
    if (before.env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = before.env;
    if (before.dev !== undefined) process.env.VOICE_DEV_TOKENS = before.dev;
  }
  assert.equal((await post({ role: 'admin' })).status, 400);
});

test('A desk session needs the staff passcode, unless none is set', async () => {
  const refused = await post({ role: 'desk', deskUser: 'asha' });
  assert.equal(refused.status, 401);
  assert.equal((await refused.json()).code, 'passcode');

  const ok = await (await post({ role: 'desk', deskUser: 'asha@carfix.in' }, STAFF)).json();
  assert.equal(claimsOf(ok).role, 'desk');
  assert.equal(claimsOf(ok).sub, 'asha@carfix.in');
  const d = h.connect(ok.wsUrl);
  await d.opened;
  d.send({ type: 'hello', v: 1 });
  assert.equal((await d.json('ready')).deskUser, 'asha@carfix.in');
  d.close();

  const pass = config.staffPasscode;
  config.staffPasscode = '';
  try {
    assert.equal((await post({ role: 'desk' })).status, 200);
  } finally {
    config.staffPasscode = pass;
  }
});

test('A reminder ring answered over the socket: only its customer, and "keep it" confirms the visit', async () => {
  const me = customer();
  const other = customer();
  const made = bookings.createBooking({
    source: 'call',
    lang: 'en',
    customer: { id: me.customer.id },
    problem: 'brakes squeak',
    codes: ['BRK-SVC'],
    car: { name: 'Hyundai Creta', segment: 'suv' },
    city: 'bengaluru',
    area: { name: 'Koramangala', zone: null },
    slot: bookings.findSlot({ city: 'bengaluru' }),
  });
  const bookingId = made.booking.id;
  const { ring } = bookings.ring(bookingId, 'desk');

  assert.equal((await post({ ringId: ring.id })).status, 401, 'sign in first');
  assert.equal((await post({ ringId: ring.id }, { 'x-customer-token': other.token })).status, 404, 'not their ring');
  const session = await (await post({ ringId: ring.id, lang: 'hi' }, { 'x-customer-token': me.token })).json();
  const claims = claimsOf(session);
  assert.equal(claims.direction, 'outbound');
  assert.equal(claims.visitId, ring.id);
  assert.equal(claims.lang, 'en'); // the booking's language, not the request's

  const c = await h.callIn(session.wsUrl);
  const greet = await c.json('say');
  assert.equal(greet.promptId, 'v1.remind_greet');
  assert.match(greet.clauses.map((cl) => cl.text).join(' '), /calling about your car visit/);
  c.send({ type: 'text', text: 'keep it' });
  assert.deepEqual(await c.json('ended'), { type: 'ended', reason: 'done', caseRef: bookingId });
  assert.equal(bookings.getBooking(bookingId).status, 'confirmed');
  assert.equal(bookings.getBooking(bookingId).reminder.outcome, 'kept');
});

test('The engine switch: call (default), conductor and stub each make a conductor; the V2 one greets over a socket', async () => {
  for (const name of ['call', 'conductor', 'stub']) {
    const make = voice.engine(name);
    assert.equal(typeof make, 'function', name);
    const c = make({ callId: 'vs_test', session: { role: 'customer', customerId: 'anon-1', lang: 'en', direction: 'inbound' }, emit() {} });
    for (const method of ['start', 'onPartial', 'onFinal', 'onPlayback', 'onSilence', 'onQueue', 'end']) assert.equal(typeof c[method], 'function', `${name}.${method}`);
  }
  const srv = await h.voiceServer({ mouth: null, createConductor: voice.engine('conductor') });
  try {
    const c = await h.callIn(srv.url(h.customerToken({ sub: 'anon-v2' })));
    const greet = await c.json('say');
    assert.equal(greet.promptId, 'greeting');
    assert.match(greet.clauses.map((cl) => cl.text).join(' '), /Bengaluru/);
    c.close();
  } finally {
    await srv.close();
  }
});

test('GET /api/voice/timing: staff only; the default call engine records each turn\'s stages, without words', async () => {
  assert.equal((await fetch(`${base}/api/voice/timing`)).status, 401);
  const session = voice.createSession({ role: 'customer', sub: 'anon-timing', lang: 'en', direction: 'inbound' });
  const c = await h.callIn(`ws://127.0.0.1:${new URL(base).port}${session.wsPath}`);
  await c.json('say');
  c.send({ type: 'text', text: 'my AC is not cooling' });
  const reply = await c.json('say', (m) => m.promptId === 'v1.car');
  c.send({ type: 'played', genId: reply.genId, clauseId: 0, state: 'started', playedMs: 0 });
  let body;
  for (let i = 0; i < 50; i++) {
    body = await (await fetch(`${base}/api/voice/timing`, { headers: STAFF })).json();
    if (body.turns.some((t) => t.callId === session.sessionId)) break;
    await h.sleep(10);
  }
  const turn = body.turns.find((t) => t.callId === session.sessionId);
  assert.ok(turn, 'the turn is listed');
  assert.equal(turn.turnSeq, 1);
  for (const stage of ['final', 'conductorDone', 'playedStarted']) assert.equal(typeof turn.at[stage], 'number', stage);
  assert.equal(typeof turn.spans.conductorMs, 'number');
  assert.equal(typeof turn.spans.totalMs, 'number');
  assert.ok(body.summary.totalMs.count >= 1);
  for (const key of ['count', 'median', 'p95']) assert.equal(typeof body.summary.totalMs[key], 'number', key);
  assert.doesNotMatch(JSON.stringify(body), /cooling/, 'no caller words');
  c.close();
});
