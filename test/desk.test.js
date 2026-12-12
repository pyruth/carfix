'use strict';

// The service desk: who a handed-over call rings, taking it, booking it on the
// phone, the mechanic's yes or no, and place names the assistant learns.
const test = require('node:test');
const assert = require('node:assert/strict');
const { call, bookings } = require('./helpers');
const staff = require('../server/staff');
const { start, server } = require('../server/index');

// Real time here: the desk counts the 45 seconds and 15 minutes from now.
call.setClock(() => new Date());

let base;
test.before(async () => {
  const s = await start(0);
  base = `http://127.0.0.1:${s.address().port}`;
});
test.after(() => server.close());

const STAFF = { 'x-staff-pass': 'test-pass' };
const post = (path, body, headers = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const get = (path, headers = {}) => fetch(base + path, { headers });

async function signIn(person) {
  const res = await post('/api/desk/signin', { person, passcode: 'test-pass' });
  assert.equal(res.status, 200);
  const { pass } = await res.json();
  return { 'x-desk-pass': pass };
}

/** A Tamil caller who asks for a person after giving the problem and the car. */
async function handedOverCall() {
  const me = await (await post('/api/me', {})).json();
  const H = { 'x-customer-token': me.token };
  const s = await (await post('/api/call/start', { lang: 'ta' }, H)).json();
  let r;
  for (const text of ['ஏசி கூலிங் இல்லை', 'ஸ்விஃப்ட்', 'ஏஜென்ட் கிட்ட பேசணும்']) r = await (await post('/api/call/turn', { callId: s.callId, text })).json();
  assert.equal(r.agent.status, 'handoff');
  return { callId: s.callId, H };
}

const person = (id, state, since, speaks) => ({ id, name: id, state, since, speaks });

test('A handed-over call rings one free person who speaks the language: the one free longest', () => {
  const now = Date.now();
  const people = [person('meena', 'free', now - 60_000, ['ta', 'kn']), person('sanjay', 'free', now - 300_000, ['ta', 'te']), person('fatima', 'free', now - 900_000, ['hi'])];
  const r = staff.route({ languageId: 'ta', handedAt: now - 5_000 }, people, now);
  assert.equal(r.stage, 'ringing');
  assert.deepEqual(r.ringing, ['sanjay']);
  assert.match(r.why, /Tamil/);

  const nobody = staff.route({ languageId: 'ml', handedAt: now - 5_000 }, people, now);
  assert.deepEqual(nobody.ringing.sort(), ['fatima', 'meena', 'sanjay'], 'no Malayalam speaker free: everyone free');

  const sos = staff.route({ languageId: 'ta', handedAt: now - 5_000, handoffReason: 'emergency' }, people, now);
  assert.equal(sos.ringing.length, 3, 'emergencies ring everyone free');
});

test('Not taken in 45 seconds it becomes a ring-back; at 15 minutes it rings everyone on the desk', () => {
  const now = Date.now();
  const people = [person('meena', 'free', now - 60_000, ['ta']), person('anjali', 'call', now, ['kn'])];
  const back = staff.route({ languageId: 'ta', handedAt: now - 50_000 }, people, now);
  assert.equal(back.stage, 'ring_back');
  assert.equal(back.deadline, now - 50_000 + staff.RING_BACK_MS);
  const late = staff.route({ languageId: 'ta', handedAt: now - staff.RING_BACK_MS - 1000 }, people, now);
  assert.equal(late.stage, 'overdue');
  assert.deepEqual(late.ringing.sort(), ['anjali', 'meena']);
  const passed = staff.route({ languageId: 'ta', handedAt: now - 50_000, passedTo: { id: 'anjali', at: now - 2000, by: 'Meena' } }, people, now);
  assert.deepEqual(passed.ringing, ['anjali'], 'a pass rings that teammate');
  assert.equal(staff.route({ takenBy: { id: 'meena' } }, people, now).stage, 'taken');
});

test('Signing in needs the team passcode; the pass names the person', async () => {
  assert.equal((await post('/api/desk/signin', { person: 'meena', passcode: 'nope' })).status, 401);
  assert.equal((await post('/api/desk/signin', { person: 'nobody', passcode: 'test-pass' })).status, 400);
  const H = await signIn('meena');
  const desk = await (await get('/api/desk', H)).json();
  assert.equal(desk.people.find((p) => p.id === 'meena').state, 'free');
  assert.equal((await post('/api/desk/pass', { callId: 'x', to: 'sanjay' }, { 'x-desk-pass': 'meena.forged' })).status, 401);
});

test('Take a handed-over call, find the area, and book it on the phone: the caller and the mechanic see it', async () => {
  const meena = await signIn('meena');
  const sanjay = await signIn('sanjay');
  const { callId, H } = await handedOverCall();

  let desk = await (await get('/api/desk', meena)).json();
  const c = desk.calls.find((x) => x.callId === callId);
  assert.equal(c.language, 'Tamil', 'the desk shows language names in English');
  assert.ok(c.route && c.route.ringing.length >= 1);

  assert.equal((await post('/api/desk/take', { callId }, meena)).status, 200);
  const taken = await post('/api/desk/take', { callId }, sanjay);
  assert.equal(taken.status, 409, 'one call, one person');

  // "Near Halasuru lake" isn't one of our areas: the desk finds the area that covers it.
  const found = await (await get(`/api/desk/areas?city=bengaluru&q=${encodeURIComponent('Near Halasuru lake, behind the Gurudwara')}`, meena)).json();
  assert.equal(found.covers.said, 'Halasuru');
  assert.equal(found.covers.area.name, 'Indiranagar');

  const times = await (await get('/api/desk/times?city=bengaluru&area=Indiranagar&zone=central&days=2', meena)).json();
  const day = times.days.find((d) => d.windows.some((w) => w.state === 'free'));
  const win = day.windows.find((w) => w.state === 'free');
  assert.ok(win.mechanic && win.mechanic.firstName);

  const book = (by, extra = {}) =>
    post(
      '/api/desk/book',
      { callId, codes: ['AC-SVC'], car: { name: 'Maruti Swift', segment: 'hatchback' }, city: 'bengaluru', area: { name: 'Indiranagar', zone: 'central' }, spot: '12, 3rd Cross, Halasuru', note: 'Gate code 42', date: day.date, startHour: win.startHour, mechanicId: win.mechanic.id, phone: '98765 43210', ...extra },
      by,
    );
  assert.equal((await book(sanjay)).status, 409, 'only the person who took it books it');
  const res = await book(meena);
  assert.equal(res.status, 200);
  const { booking } = await res.json();
  assert.equal(booking.bookedBy, 'Meena');
  assert.equal(booking.note, 'Gate code 42');
  assert.equal(booking.acceptedAt, null, 'waits for the mechanic to accept');
  assert.equal((await book(meena)).status, 409, 'booked once');

  // The caller's app: the booking, made by the team, with the number they gave on the phone.
  const mine = await (await get('/api/me', H)).json();
  assert.equal(mine.customer.phone, '9876543210');
  const theirs = mine.bookings.find((b) => b.id === booking.id);
  assert.equal(theirs.callId, callId);
  assert.equal(theirs.bookedBy, 'team');

  desk = await (await get('/api/desk', meena)).json();
  const done = desk.calls.find((x) => x.callId === callId);
  assert.equal(done.desk.outcome, 'booked');
  assert.equal(done.booking.id, booking.id);

  // The mechanic can't make it: it comes back to the desk, which gives it to someone else.
  const mid = booking.mechanic.id;
  const no = await post(`/api/mechanic/${mid}/jobs/${booking.id}/accept`, { accept: false }, STAFF);
  assert.equal(no.status, 200);
  desk = await (await get('/api/desk', meena)).json();
  assert.equal(desk.bookings.find((b) => b.id === booking.id).needsMechanic, 'cant_make');
  const choices = await (await get(`/api/desk/choices?city=bengaluru&area=Indiranagar&zone=central&date=${day.date}&hour=${win.startHour}&booking=${booking.id}`, meena)).json();
  const other = choices.mechanics.find((m) => m.id !== mid);
  assert.ok(other, 'someone else is free then');
  const moved = await (await post('/api/desk/reassign', { bookingId: booking.id, mechanicId: other.id }, meena)).json();
  assert.equal(moved.booking.mechanic.id, other.id);
  assert.equal(moved.booking.needsMechanic, null);
  const yes = await (await post(`/api/mechanic/${other.id}/jobs/${booking.id}/accept`, { accept: true }, STAFF)).json();
  assert.ok(yes.job.acceptedAt);
  assert.equal(yes.job.note, 'Gate code 42');
});

test('A place name taught on the desk is used by the assistant once a desk lead approves it', async () => {
  const anjali = await signIn('anjali');
  const meena = await signIn('meena'); // the desk lead
  const taught = await post('/api/desk/teach', { alias: 'Ulsoor lake', area: 'Indiranagar', city: 'bengaluru' }, anjali);
  assert.equal(taught.status, 200);
  assert.equal(bookings.aliasArea('car is near ulsoor lake'), null, 'not used before a lead checks it');
  const key = (await (await get('/api/desk', meena)).json()).aliases.find((a) => a.alias === 'Ulsoor lake').key;
  assert.equal((await post('/api/desk/aliases', { key, approve: true }, anjali)).status, 403, 'only a desk lead approves');
  assert.equal((await post('/api/desk/aliases', { key, approve: true }, meena)).status, 200);
  assert.equal(bookings.aliasArea('car is near ulsoor lake').name, 'Indiranagar');
});

test('A handed-over call can be closed without a booking, with the reason', async () => {
  const fatima = await signIn('fatima');
  const { callId } = await handedOverCall();
  await post('/api/desk/take', { callId }, fatima);
  const res = await post('/api/desk/close', { callId, outcome: 'no_answer' }, fatima);
  assert.equal(res.status, 200);
  const desk = await (await get('/api/desk', fatima)).json();
  const c = desk.calls.find((x) => x.callId === callId);
  assert.equal(c.desk.outcome, 'no_answer');
  assert.equal(c.desk.by, 'Fatima');
});
