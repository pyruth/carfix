'use strict';

// The service desk: who a handed-over call rings, taking it, booking it on the
// phone, the mechanic's yes or no, and place names the assistant learns.
const test = require('node:test');
const assert = require('node:assert/strict');
const { call, bookings } = require('./helpers');
const team = require('../server/team');
const { start, server } = require('../server/index');

// Real time here: the desk counts the 45 seconds from now.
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

/** A desk person signs in with their own email (without Supabase the password is STAFF_PASSCODE) and goes on the desk. */
const signedIn = new Map();
async function signIn(person) {
  let H = signedIn.get(person);
  if (!H) {
    const res = await post('/api/staff/login', { email: `${person}@carfix.demo`, password: 'test-pass' });
    assert.equal(res.status, 200);
    const { token, person: me } = await res.json();
    assert.equal(me.id, person);
    H = { 'x-staff-token': token };
    signedIn.set(person, H);
  }
  assert.equal((await post('/api/desk/signin', { available: true }, H)).status, 200);
  return H;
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

// Waiting for a person is the voice queue's (hold music; nobody on the desk or 20 minutes: "we'll
// call you back"). The team decides who is offered the caller first.
const onHold = (waitedMs) => ({ ticket: { state: 'waiting', waitedMs } });

test('A caller on hold goes first to one free person who speaks the language: the one free longest', () => {
  const now = Date.now();
  const people = [person('meena', 'free', now - 60_000, ['ta', 'kn']), person('sanjay', 'free', now - 300_000, ['ta', 'te']), person('fatima', 'free', now - 900_000, ['hi'])];
  const r = team.route({ languageId: 'ta', handedAt: now - 5_000 }, people, now, onHold(5_000));
  assert.equal(r.stage, 'ringing');
  assert.deepEqual(r.ringing, ['sanjay']);
  assert.match(r.why, /Tamil/);

  const nobody = team.route({ languageId: 'ml', handedAt: now - 5_000 }, people, now, onHold(5_000));
  assert.deepEqual(nobody.ringing.sort(), ['fatima', 'meena', 'sanjay'], 'no Malayalam speaker free: everyone free');

  const sos = team.route({ languageId: 'ta', handedAt: now - 5_000, handoffReason: 'emergency' }, people, now, onHold(5_000));
  assert.equal(sos.ringing.length, 3, 'emergencies ring everyone free');
});

test('Not taken in 45 seconds it goes to everyone free; told we will call back, it is a ring-back', () => {
  const now = Date.now();
  const people = [person('meena', 'free', now - 60_000, ['ta']), person('fatima', 'free', now - 30_000, ['hi']), person('anjali', 'call', now, ['kn'])];
  const first = team.route({ languageId: 'ta', handedAt: now - 10_000 }, people, now, onHold(10_000));
  assert.deepEqual(first.ringing, ['meena']);
  assert.equal(first.deadline, now - 10_000 + 20 * 60 * 1000, 'on hold until the 20-minute callback');
  const later = team.route({ languageId: 'ta', handedAt: now - 50_000 }, people, now, onHold(50_000));
  assert.equal(later.stage, 'ringing');
  assert.deepEqual(later.ringing.sort(), ['fatima', 'meena']);
  const back = team.route({ languageId: 'ta', handedAt: now - 50_000 }, people, now, { ticket: { state: 'callback', waitedMs: 1_200_000 } });
  assert.equal(back.stage, 'ring_back');
  assert.deepEqual(back.ringing, ['meena'], 'the ring-back goes to the Tamil speaker');
  assert.match(back.why, /call them back/);
  assert.equal(team.route({ languageId: 'ta', handedAt: now - 50_000 }, people, now).stage, 'ring_back', 'not on the voice line: a ring-back');
  const passed = team.route({ languageId: 'ta', handedAt: now - 50_000, passedTo: { id: 'anjali', at: now - 2000, by: 'Meena' } }, people, now, onHold(50_000));
  assert.deepEqual(passed.ringing, ['anjali'], 'a pass rings that teammate');
  assert.equal(team.route({ takenBy: { id: 'meena' } }, people, now).stage, 'taken');
  assert.equal(team.route({ languageId: 'ta' }, people, now, { ticket: { state: 'connected' } }).stage, 'taken', 'on the live line with a person');
});

test('The voice queue offers a waiting caller first to the free person who speaks their language', () => {
  team._reset();
  for (const id of ['meena', 'fatima']) team.signIn(id);
  const free = ['meena@carfix.demo', 'fatima@carfix.demo'];
  assert.deepEqual(team.preferDesks({ lang: 'ta', waitedMs: 1000 }, free), ['meena@carfix.demo']);
  assert.deepEqual(team.preferDesks({ lang: 'hi', waitedMs: 1000 }, free), ['fatima@carfix.demo']);
  assert.equal(team.preferDesks({ lang: 'ta', waitedMs: 50_000 }, free), null, 'after 45 seconds: every free desk');
  assert.equal(team.preferDesks({ lang: 'ta', urgent: true, waitedMs: 0 }, free), null, 'emergencies: every free desk');
  assert.equal(team.preferDesks({ lang: 'te', waitedMs: 1000 }, free), null, 'nobody speaks it: every free desk');
});

test('Signing in: each desk person with their own email; the shared passcode is not a person', async () => {
  assert.equal((await post('/api/staff/login', { email: 'meena@carfix.demo', password: 'nope' })).status, 401);
  assert.equal((await post('/api/staff/login', { email: 'nobody@carfix.demo', password: 'test-pass' })).status, 401);
  const H = await signIn('meena');
  const me = await (await get('/api/staff/me', H)).json();
  assert.equal(me.person.id, 'meena');
  assert.equal(me.person.lead, true);
  assert.deepEqual(me.person.speaks, ['ta', 'kn', 'en']);
  const desk = await (await get('/api/desk', H)).json();
  assert.equal(desk.people.find((p) => p.id === 'meena').state, 'free');
  assert.equal((await post('/api/desk/pass', { callId: 'x', to: 'sanjay' }, { 'x-staff-token': 'forged' })).status, 401);
  assert.equal((await post('/api/desk/take', { callId: 'x' }, { 'x-desk-pass': 'meena.anything' })).status, 401, 'the old per-person pass is gone');
  assert.equal((await post('/api/desk/close', { callId: 'x' }, STAFF)).status, 401, 'the team passcode alone is not a person');
  const mechanic = await (await post('/api/staff/login', { email: 'mechanic1@carfix.demo', password: 'test-pass' })).json();
  assert.equal(mechanic.person, undefined, 'a mechanic is not a desk person');
  assert.equal((await get('/api/desk', { 'x-staff-token': mechanic.token })).status, 403, 'a mechanic is not on the desk');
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
  // Tomorrow: late in the day, today's last windows are too close for a second mechanic.
  const day = times.days.slice(1).find((d) => d.windows.some((w) => w.state === 'free'));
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
