'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers');
const config = require('../server/config');
const { start, server } = require('../server/index');

let base;
test.before(async () => {
  const s = await start(0);
  base = `http://127.0.0.1:${s.address().port}`;
});
test.after(() => server.close());

const STAFF = { 'x-staff-pass': 'test-pass' };

const post = (path, body, headers = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('Keys never reach the browser', async () => {
  config.anthropicKey = 'fake-anthropic-SECRET-VALUE';
  config.sarvamKey = 'sarvam-SECRET-VALUE';
  const text = await (await fetch(`${base}/api/config`)).text();
  config.anthropicKey = '';
  config.sarvamKey = '';
  assert.doesNotMatch(text, /SECRET/);
  const cfg = JSON.parse(text);
  assert.equal(cfg.languages.length, 5);
  assert.ok(cfg.limits && typeof cfg.limits.callsLeft === 'number');
  // The sign-up screen lists only the cities we book in (CARFIX_SERVICE_CITIES); it adds "Another city" itself.
  assert.deepEqual(cfg.cities, [{ id: 'bengaluru', name: 'Bengaluru' }]);
});

test('Pages carry security headers', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('permissions-policy'), /microphone=\(self\)/);
});

test('Nothing outside the public folder is served', async () => {
  for (const path of ['/%2e%2e/package.json', '/%2e%2e%2fserver%2fconfig.js', '/..%2f.env']) {
    const res = await fetch(base + path);
    assert.ok([403, 404].includes(res.status), `${path} -> ${res.status}`);
  }
});

test('A call over HTTP; the desk needs the passcode, then sees it', async () => {
  const startRes = await (await post('/api/call/start', { lang: 'en' })).json();
  const reply = await (await post('/api/call/turn', { callId: startRes.callId, text: 'AC not cooling in my Swift' })).json();
  assert.equal(reply.agent.step, 'area');
  const locked = await fetch(`${base}/api/desk`);
  assert.equal(locked.status, 401);
  assert.equal((await locked.json()).code, 'passcode');
  assert.equal((await fetch(`${base}/api/desk`, { headers: { 'x-staff-pass': 'wrong' } })).status, 401);
  const desk = await (await fetch(`${base}/api/desk`, { headers: STAFF })).json();
  assert.ok(desk.calls.some((c) => c.callId === startRes.callId));
  assert.equal(typeof desk.stats.calls, 'number');
  const gone = await post('/api/call/turn', { callId: 'nope', text: 'hi' });
  assert.equal(gone.status, 404);
});

test('Audio routes are closed when Sarvam is off, and bad input is rejected', async () => {
  const startRes = await (await post('/api/call/start', { lang: 'en' })).json();
  const stt = await fetch(`${base}/api/call/stt?callId=${startRes.callId}`, { method: 'POST', body: Buffer.alloc(5000) });
  assert.equal(stt.status, 409);
  const speech = await fetch(`${base}/api/call/speech?callId=${startRes.callId}&n=1`);
  assert.equal(speech.status, 404);
  const bad = await fetch(`${base}/api/call/turn`, { method: 'POST', body: '{not json' });
  assert.equal(bad.status, 400);
  const big = await post('/api/call/turn', { callId: startRes.callId, text: 'x'.repeat(20000) });
  assert.equal(big.status, 413);
});

test('The desk can take a handed-over call over HTTP', async () => {
  const s = await (await post('/api/call/start', { lang: 'en' })).json();
  await post('/api/call/turn', { callId: s.callId, text: 'my car is on fire' });
  assert.equal((await post('/api/desk/take', { callId: s.callId })).status, 401, 'passcode first');
  const ok = await (await post('/api/desk/take', { callId: s.callId }, STAFF)).json();
  assert.ok(ok.agent.agentJoinedAt);
  const status = await (await fetch(`${base}/api/call/status?callId=${s.callId}`)).json();
  assert.ok(status.agent.agentJoinedAt, 'the caller sees it');
});

test('Sign up, book on a call, then add the spot and change the time in the app', async () => {
  const bad = await post('/api/me', { phone: '12345', city: 'bengaluru' });
  assert.equal(bad.status, 400);
  const me = await (await post('/api/me', { phone: '+91 98450 11111', name: 'Asha', city: 'bengaluru' })).json();
  assert.ok(me.token);
  assert.equal(me.customer.phone, '9845011111');
  const H = { 'x-customer-token': me.token };

  const s = await (await post('/api/call/start', { lang: 'en' }, H)).json();
  for (const text of ['my brakes are squeaking', 'Creta', 'Koramangala']) await post('/api/call/turn', { callId: s.callId, text });
  const booked = await (await post('/api/call/turn', { callId: s.callId, text: 'yes' })).json();
  assert.equal(booked.agent.step, 'anythingElse', 'booked, then "Is there anything else?"');
  const id = booked.agent.booking.id;
  const bye = await (await post('/api/call/turn', { callId: s.callId, text: 'no thanks' })).json();
  assert.equal(bye.agent.status, 'booked');
  assert.equal(bye.ended, true);

  const mine = await (await fetch(`${base}/api/me`, { headers: H })).json();
  assert.equal(mine.bookings.length, 1);
  const b = mine.bookings[0];
  assert.equal(b.id, id);
  assert.equal(b.spot, null);
  assert.equal(b.mechanic.firstName, booked.agent.booking.mechanic);
  assert.ok(b.estimate.low < b.estimate.high);
  assert.ok(!JSON.stringify(b).includes('garage'), 'customers never see garage names');

  assert.equal((await post(`/api/me/bookings/${id}/spot`, { address: '' }, H)).status, 400);
  const spot = await (await post(`/api/me/bookings/${id}/spot`, { address: 'Flat 4B, 5th Cross', landmark: 'near the temple', lat: null, lng: null }, H)).json();
  assert.equal(spot.booking.spot.address, 'Flat 4B, 5th Cross');
  assert.equal(spot.booking.spot.lat, null, 'no location shared means no pin');

  const times = await (await fetch(`${base}/api/me/bookings/${id}/times?days=3`, { headers: H })).json();
  const free = times.days.flatMap((d) => d.windows.map((w) => ({ date: d.date, ...w }))).find((w) => w.free && !(w.date === b.slot.date && w.startHour === b.slot.startHour));
  assert.ok(free, 'some other time is free');
  const moved = await (await post(`/api/me/bookings/${id}/time`, { date: free.date, startHour: free.startHour }, H)).json();
  assert.equal(moved.booking.slot.startHour, free.startHour);
  assert.equal((await post(`/api/me/bookings/${id}/time`, { date: free.date, startHour: 8 }, H)).status, 400, 'only the times shown');

  // Signed out, or someone else: no access.
  assert.equal((await fetch(`${base}/api/me`)).status, 401);
  const other = await (await post('/api/me', { phone: '9845022222', city: 'bengaluru' })).json();
  const O = { 'x-customer-token': other.token };
  assert.equal((await post(`/api/me/bookings/${id}/cancel`, {}, O)).status, 404);
  assert.equal((await fetch(`${base}/api/me/bookings/${id}/times`, { headers: O })).status, 404);
});

test('The mechanic moves the job along, sends the final price, and the customer approves', async () => {
  const me = await (await post('/api/me', { phone: '9845033333', city: 'bengaluru' })).json();
  const H = { 'x-customer-token': me.token };
  const s = await (await post('/api/call/start', { lang: 'en' }, H)).json();
  for (const text of ['need a general service', 'Swift', 'Indiranagar']) await post('/api/call/turn', { callId: s.callId, text });
  const id = (await (await post('/api/call/turn', { callId: s.callId, text: 'yes' })).json()).agent.booking.id;

  const desk = await (await fetch(`${base}/api/desk`, { headers: STAFF })).json();
  const mech = desk.bookings.find((x) => x.id === id).mechanic.id;
  assert.equal((await fetch(`${base}/api/mechanic/${mech}/jobs`)).status, 401, 'passcode first');
  const jobs = await (await fetch(`${base}/api/mechanic/${mech}/jobs`, { headers: STAFF })).json();
  assert.ok(jobs.jobs.some((j) => j.id === id));

  const go = (status) => post(`/api/mechanic/${mech}/jobs/${id}/status`, { status }, STAFF);
  assert.equal((await go('done')).status, 409, 'not before the price is approved');
  assert.equal((await go('on_the_way')).status, 200);
  assert.equal((await go('arrived')).status, 200);
  const quote = (items) => post(`/api/mechanic/${mech}/jobs/${id}/final-quote`, { items }, STAFF);
  assert.equal((await quote([])).status, 400);
  assert.equal((await quote([{ label: 'Oil and filters', amount: 2100 }, { label: 'Labour', amount: 900 }])).status, 200);

  const seen = await (await fetch(`${base}/api/me`, { headers: H })).json();
  assert.equal(seen.bookings[0].finalQuote.total, 3000);
  assert.equal(seen.bookings[0].status, 'quoted');
  const ok = await (await post(`/api/me/bookings/${id}/decision`, { decision: 'approve' }, H)).json();
  assert.equal(ok.booking.finalQuote.status, 'approved');
  assert.equal((await quote([{ label: 'Labour', amount: 100 }])).status, 409, 'no changes after approval');
  assert.equal((await go('done')).status, 200);

  // Another mechanic cannot touch it.
  assert.equal((await post(`/api/mechanic/nobody-m1/jobs/${id}/status`, { status: 'arrived' }, STAFF)).status, 404);
});

test('The reminder call rings the app; answering it can keep, move or cancel the visit', async () => {
  const me = await (await post('/api/me', { phone: '9845044444', city: 'bengaluru' })).json();
  const H = { 'x-customer-token': me.token };
  const s = await (await post('/api/call/start', { lang: 'en' }, H)).json();
  for (const text of ['my AC is not cooling', 'Swift', 'Jayanagar']) await post('/api/call/turn', { callId: s.callId, text });
  const id = (await (await post('/api/call/turn', { callId: s.callId, text: 'yes' })).json()).agent.booking.id;

  assert.equal((await post('/api/desk/remind', { bookingId: id })).status, 401);
  const rung = await (await post('/api/desk/remind', { bookingId: id }, STAFF)).json();
  assert.ok(rung.ring.id);
  const other = await (await post('/api/me', { phone: '9845055555', city: 'bengaluru' })).json();
  assert.equal((await post('/api/call/start', { lang: 'en', ringId: rung.ring.id }, { 'x-customer-token': other.token })).status, 404, 'only the customer can answer');

  const call = await (await post('/api/call/start', { lang: 'en', ringId: rung.ring.id }, H)).json();
  assert.equal(call.agent.kind, 'reminder');
  assert.match(call.say, /calling about your car visit/);
  const kept = await (await post('/api/call/turn', { callId: call.callId, text: 'keep it' })).json();
  assert.equal(kept.agent.status, 'done');
  assert.equal(kept.agent.outcome, 'kept');
  const after = await (await fetch(`${base}/api/me`, { headers: H })).json();
  assert.equal(after.bookings.find((b) => b.id === id).status, 'confirmed');

  // A declined ring changes nothing.
  const again = await (await post('/api/desk/remind', { bookingId: id }, STAFF)).json();
  assert.equal((await post(`/api/me/rings/${again.ring.id}/decline`, {}, H)).status, 200);
  const still = await (await fetch(`${base}/api/me`, { headers: H })).json();
  assert.equal(still.bookings.find((b) => b.id === id).status, 'confirmed');
});

test('The desk and mechanic pages are served', async () => {
  for (const path of ['/desk', '/mechanic']) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type'), /text\/html/);
  }
});

test('Too many new calls from one visitor are slowed down', async () => {
  let limited = false;
  for (let i = 0; i < 20 && !limited; i++) {
    const res = await post('/api/call/start', { lang: 'en' });
    limited = res.status === 429;
  }
  assert.ok(limited);
});

test('After a restart: old handed-over calls can still be taken, and half-finished calls are not "live"', async () => {
  const bookings = require('../server/bookings');
  const now = Date.now();
  bookings.saveCall({ callId: 'saved-handoff', kind: 'booking', status: 'handoff', handoffReason: 'emergency', startedAt: now, transcript: [] });
  bookings.saveCall({ callId: 'saved-midway', kind: 'booking', status: 'in_progress', startedAt: now, transcript: [] });
  const taken = await (await post('/api/desk/take', { callId: 'saved-handoff' }, STAFF)).json();
  assert.ok(taken.agent.agentJoinedAt);
  assert.equal((await post('/api/desk/take', { callId: 'saved-midway' }, STAFF)).status, 409);
  const desk = await (await fetch(`${base}/api/desk`, { headers: STAFF })).json();
  assert.ok(desk.calls.find((c) => c.callId === 'saved-handoff').agentJoinedAt);
  assert.equal(desk.calls.find((c) => c.callId === 'saved-midway').status, 'abandoned');
});

test('A ringing reminder shows when the app opens, and stops if the visit is cancelled', async () => {
  const bookings = require('../server/bookings');
  const me = await (await post('/api/me', { phone: '9845066666', city: 'bengaluru' })).json();
  const H = { 'x-customer-token': me.token };
  // Booked directly: this file's earlier tests have used up this visitor's new calls.
  const area = { name: 'Jayanagar', zone: 'south' };
  const slot = bookings.findSlot({ city: 'bengaluru', area });
  const { id } = bookings.createBooking({ source: 'app', customer: { id: me.customer.id }, codes: ['AC-SVC'], car: { name: 'Maruti Swift', segment: 'hatch' }, city: 'bengaluru', area, slot }).booking;

  const rung = await (await post('/api/desk/remind', { bookingId: id }, STAFF)).json();
  const opened = await (await fetch(`${base}/api/me`, { headers: H })).json();
  assert.equal(opened.ring.id, rung.ring.id);
  assert.equal((await (await post('/api/desk/remind', { bookingId: id }, STAFF)).json()).ring.id, rung.ring.id, 'pressing again rings the same call');

  await post(`/api/me/bookings/${id}/cancel`, {}, H);
  const after = await (await fetch(`${base}/api/me`, { headers: H })).json();
  assert.equal(after.ring, null, 'cancelling stops the ring');
  const b = (await (await fetch(`${base}/api/desk`, { headers: STAFF })).json()).bookings.find((x) => x.id === id);
  assert.ok(!JSON.stringify(b).includes('stays booked'));
});
