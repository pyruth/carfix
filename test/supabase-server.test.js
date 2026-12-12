'use strict';

// The whole server with Supabase configured, against a fake Supabase:
// data loaded before listening, health, two devices on one number, staff
// sign-in and roles, "can't make it" and reassigning, and the flush on shutdown.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeSupabase } = require('./fake-supabase');

process.env.ANTHROPIC_API_KEY = '';
process.env.SARVAM_API_KEY = '';
process.env.DATABASE_FILE = ':memory:';
process.env.STAFF_PASSCODE = 'old-passcode'; // must not open anything once Supabase is on
process.env.RATE_LIMIT_SCALE = '3';
process.env.SUPABASE_RETRY_MS = '20';

const fake = createFakeSupabase();
const MORNING = new Date('2026-12-01T05:30:00Z');
let base;
let app;
let bookings;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(15);
  }
  return check();
}
const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const get = (path, headers = {}) => fetch(base + path, { headers });
const health = async () => (await (await get('/api/health')).json()).data;
const login = async (email, password) => (await post('/api/staff/login', { email, password })).json();
const T = (session) => ({ 'x-staff-token': session.token });

const PASSWORDS = { 'desk@carfix.demo': 'desk-pw-1', 'mechanic1@carfix.demo': 'm1-pw', 'mechanic2@carfix.demo': 'm2-pw', 'mechanic3@carfix.demo': 'm3-pw', 'mechanic4@carfix.demo': 'm4-pw', 'gone@carfix.demo': 'gone-pw' };
const OLD_AT = '2026-11-20T10:00:00.000Z';

test.before(async () => {
  await fake.listen();
  process.env.SUPABASE_URL = fake.url;
  process.env.SUPABASE_SECRET_KEY = fake.SECRET;
  process.env.SUPABASE_PUBLISHABLE_KEY = fake.PUBLISHABLE;

  // What Supabase already holds from before a restart.
  const old = { id: 'c_old', phone: '9845000001', name: 'Meena', city: 'bengaluru', otherCity: null, lastArea: null, createdAt: Date.parse(OLD_AT), updatedAt: Date.parse(OLD_AT) };
  fake.tables.customers.push({ id: 'c_old', phone: '9845000001', data: old, created_at: OLD_AT, updated_at: OLD_AT });
  const booking = {
    id: 'CF1001', status: 'booked', source: 'call', callId: 'call-old', lang: 'en',
    customer: { id: 'c_old', name: 'Meena', phone: '9845000001' },
    problem: 'brakes squeaking', summary: null, transcript: [], jobs: [{ code: 'BRK-SVC', name: 'Brake service' }],
    kind: 'fixed', where: 'doorstep', car: { name: 'Maruti Swift', segment: 'hatch' }, city: 'bengaluru',
    area: { name: 'Koramangala', zone: 'south' }, spot: null, estimate: { low: 1200, high: 1800, visitFee: 0 },
    slot: { date: '2026-12-03', startHour: 9 }, garageId: 'kaveri', mechanicId: 'm2', needsDesk: null,
    reminder: null, finalQuote: null, history: [], createdAt: Date.parse(OLD_AT), updatedAt: Date.parse(OLD_AT),
  };
  fake.tables.bookings.push({ id: 'CF1001', customer_id: 'c_old', mechanic_id: 'm2', slot_date: '2026-12-03', slot_hour: 9, status: 'booked', data: booking, created_at: OLD_AT, updated_at: OLD_AT });
  fake.tables.calls.push({ id: 'call-old', customer_id: 'c_old', status: 'booked', data: { callId: 'call-old', kind: 'booking', status: 'booked', startedAt: Date.parse(OLD_AT), durationSec: 95, summary: 'Brakes squeaking on a Swift', booking: { id: 'CF1001' } }, created_at: OLD_AT, updated_at: OLD_AT });
  for (let i = 0; i < 1500; i++) fake.tables.not_serviceable.push({ id: i + 1, data: { id: `ns-${i}`, city: 'Lucknow', at: Date.parse(OLD_AT) }, created_at: OLD_AT });

  for (const [email, pw] of Object.entries(PASSWORDS)) fake.addUser(email, pw);
  fake.addStaff('desk@carfix.demo', 'desk', null, { displayName: 'Service desk' });
  for (const n of [1, 2, 3, 4]) fake.addStaff(`mechanic${n}@carfix.demo`, 'mechanic', `m${n}`);
  fake.addStaff('gone@carfix.demo', 'mechanic', 'm9', { active: false });

  require('../server/call').setClock(() => MORNING);
  bookings = require('../server/bookings');
  app = require('../server/index');
  const s = await app.start(0);
  base = `http://127.0.0.1:${s.address().port}`;
});
test.after(() => fake.close());

test('On start every table is loaded from Supabase; health says it is in sync', async () => {
  const data = await health();
  assert.equal(data.store, 'supabase');
  assert.equal(data.loaded, true);
  assert.equal(data.inSync, true);
  assert.equal(data.pending, 0);
  const conn = bookings.connection();
  assert.equal(conn.prepare('SELECT COUNT(*) AS n FROM not_serviceable').get().n, 1500, 'both pages');
  assert.equal(conn.prepare('SELECT created_at FROM bookings WHERE id = ?').get('CF1001').created_at, Date.parse(OLD_AT));
  const cfg = await (await get('/api/config')).json();
  assert.equal(cfg.staffAuth, 'email');
  assert.equal(cfg.staffLocked, true);
  assert.doesNotMatch(JSON.stringify(cfg), /sb_secret|sb_publishable/);
});

test('A returning number on a new device gets the same customer, bookings and past calls', async () => {
  const me = await (await post('/api/me', { phone: '98450 00001', city: 'bengaluru' })).json();
  assert.equal(me.customer.id, 'c_old');
  assert.equal(me.customer.name, 'Meena', 'the name stays');
  const mine = await (await get('/api/me', { 'x-customer-token': me.token })).json();
  assert.deepEqual(mine.bookings.map((b) => b.id), ['CF1001']);
  assert.equal(mine.calls[0].callId, 'call-old');
  assert.equal(mine.calls[0].summary, 'Brakes squeaking on a Swift');
  assert.equal(mine.calls[0].bookingId, 'CF1001');
});

/** Read a server-sent events stream into `events` until aborted. */
function listen(path) {
  const controller = new AbortController();
  const events = [];
  const ready = fetch(base + path, { signal: controller.signal }).then(async (res) => {
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    (async () => {
      let buf = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += Buffer.from(value).toString('utf8');
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const line = chunk.split('\n').find((l) => l.startsWith('data: '));
            if (line) events.push(JSON.parse(line.slice(6)));
          }
        }
      } catch {
        /* aborted */
      }
    })();
  });
  return { events, ready, stop: () => controller.abort() };
}

test('Two devices, one number: same history, live updates on both, and either can call', async () => {
  const a = await (await post('/api/me', { phone: '9845011111', name: 'Asha', city: 'bengaluru' })).json();
  const b = await (await post('/api/me', { phone: '+91 98450 11111', city: 'bengaluru' })).json();
  assert.equal(a.customer.id, b.customer.id);
  assert.notEqual(a.token, b.token, 'each device has its own token');
  const A = { 'x-customer-token': a.token };
  const B = { 'x-customer-token': b.token };

  const streamA = listen(`/api/me/events?token=${a.token}`);
  const streamB = listen(`/api/me/events?token=${b.token}`);
  await Promise.all([streamA.ready, streamB.ready]);

  // Device A books on a call.
  const s = await (await post('/api/call/start', { lang: 'en' }, A)).json();
  for (const text of ['my brakes are squeaking', 'Creta', 'Koramangala']) await post('/api/call/turn', { callId: s.callId, text });
  const yes = await (await post('/api/call/turn', { callId: s.callId, text: 'yes' })).json();
  assert.equal(yes.agent.step, 'anythingElse', 'booked, then "anything else?"');
  const booked = await (await post('/api/call/turn', { callId: s.callId, text: 'no' })).json();
  assert.equal(booked.agent.status, 'booked');
  const id = booked.agent.booking.id;

  // Device B sees the booking and the call; both got the live update.
  const seen = await (await get('/api/me', B)).json();
  assert.deepEqual(seen.bookings.map((x) => x.id), [id]);
  assert.ok(seen.calls.some((c) => c.callId === s.callId && c.bookingId === id));
  assert.ok(await until(() => streamA.events.some((e) => e.type === 'booking' && e.id === id)));
  assert.ok(await until(() => streamB.events.some((e) => e.type === 'booking' && e.id === id)));

  // Device B changes the time; device A hears about it.
  const times = await (await get(`/api/me/bookings/${id}/times?days=3`, B)).json();
  const free = times.days.flatMap((d) => d.windows.map((w) => ({ date: d.date, ...w }))).find((w) => w.free && w.startHour !== seen.bookings[0].slot.startHour);
  const before = streamA.events.length;
  assert.equal((await post(`/api/me/bookings/${id}/time`, { date: free.date, startHour: free.startHour }, B)).status, 200);
  assert.ok(await until(() => streamA.events.slice(before).some((e) => e.type === 'booking' && e.id === id)));

  // Device B can start a call of its own, as the same customer.
  const second = await post('/api/call/start', { lang: 'en' }, B);
  assert.equal(second.status, 200);
  const started = await second.json();
  assert.equal(started.agent.customer.id, a.customer.id);
  streamA.stop();
  streamB.stop();

  // And it all reached Supabase: one customer, two sessions, the booking, the calls.
  assert.ok(await until(async () => (await health()).pending === 0));
  assert.equal(fake.tables.customers.filter((c) => c.phone === '9845011111').length, 1);
  assert.equal(fake.tables.sessions.filter((x) => x.customer_id === a.customer.id).length, 2);
  const row = fake.tables.bookings.find((x) => x.id === id);
  assert.equal(row.slot_date, free.date);
  assert.equal(row.customer_id, a.customer.id);
  assert.match(row.created_at, /^\d{4}-\d{2}-\d{2}T/, 'a timestamp, not milliseconds');
  assert.ok(fake.tables.calls.some((c) => c.id === s.callId && c.customer_id === a.customer.id));
});

test('Supabase down for a moment: requests never wait, health shows the writes pending, then catches up', async () => {
  fake.failNextWrites(3, 503);
  const started = Date.now();
  const me = await (await post('/api/me', { phone: '9845022222', city: 'chennai' })).json();
  assert.ok(Date.now() - started < 500, 'sign-up did not wait for Supabase');
  assert.ok(me.token);
  assert.ok(await until(async () => (await health()).pending > 0 || fake.tables.customers.some((c) => c.id === me.customer.id)));
  assert.ok(await until(async () => (await health()).inSync, 5000));
  const i = fake.writes.findIndex((w) => w.table === 'customers' && w.rows.some((r) => r.id === me.customer.id));
  const j = fake.writes.findIndex((w) => w.table === 'sessions' && w.rows.some((r) => r.customer_id === me.customer.id));
  assert.ok(i >= 0 && j > i, 'the customer reached Supabase before the session');
});

test('Staff sign in by email: wrong password, unknown and switched-off accounts are refused', async () => {
  const wrong = await post('/api/staff/login', { email: 'desk@carfix.demo', password: 'nope' });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).code, 'bad_login');
  assert.equal((await post('/api/staff/login', { email: 'nobody@carfix.demo', password: 'x' })).status, 401);
  const off = await post('/api/staff/login', { email: 'gone@carfix.demo', password: PASSWORDS['gone@carfix.demo'] });
  assert.equal(off.status, 403);
  assert.equal((await off.json()).code, 'not_staff');
  assert.equal((await post('/api/staff/login', { email: 'not-an-email', password: 'x' })).status, 400);

  const desk = await login('DESK@carfix.demo', PASSWORDS['desk@carfix.demo']);
  assert.equal(desk.role, 'desk');
  assert.equal(desk.mechanicId, null);
  assert.equal(desk.displayName, 'Service desk');
  assert.ok(desk.token && desk.expiresAt > Date.now());

  const mech = await login('mechanic3@carfix.demo', PASSWORDS['mechanic3@carfix.demo']);
  assert.equal(mech.role, 'mechanic');
  assert.equal(mech.mechanicId, 'm3');
  assert.deepEqual(await (await get('/api/staff/me', T(mech))).json(), { role: 'mechanic', mechanicId: 'm3', displayName: null, email: 'mechanic3@carfix.demo' });
});

test('The old passcode no longer opens anything once Supabase is on', async () => {
  for (const path of ['/api/desk', '/api/mechanic/m1/jobs', '/api/mechanics']) {
    const res = await get(path, { 'x-staff-pass': 'old-passcode' });
    assert.equal(res.status, 401, path);
    assert.equal((await res.json()).code, 'staff_signed_out');
  }
});

test('Roles: the desk sees everything; a mechanic only their own jobs', async () => {
  const desk = await login('desk@carfix.demo', PASSWORDS['desk@carfix.demo']);
  const m1 = await login('mechanic1@carfix.demo', PASSWORDS['mechanic1@carfix.demo']);
  assert.equal((await get('/api/desk', T(desk))).status, 200);
  assert.equal((await get('/api/mechanics', T(desk))).status, 200);
  assert.equal((await get('/api/mechanic/m2/jobs', T(desk))).status, 200, 'the desk may look at any mechanic');

  assert.equal((await get('/api/mechanic/m1/jobs', T(m1))).status, 200);
  for (const path of ['/api/mechanic/m2/jobs', '/api/mechanic/m2/events', '/api/desk', '/api/desk/events', '/api/mechanics', '/api/voice/timing']) {
    const res = await get(path, T(m1));
    assert.equal(res.status, 403, path);
    assert.equal((await res.json()).code, 'forbidden');
  }
  assert.equal((await post('/api/mechanic/m2/jobs/CF1001/status', { status: 'on_the_way' }, T(m1))).status, 403, "another mechanic's job");
  assert.equal((await post('/api/mechanic/m2/jobs/CF1001/status', { status: 'on_the_way' }, T(desk))).status, 403, 'only the mechanic moves their job');
  assert.equal((await post('/api/desk/remind', { bookingId: 'CF1001' }, T(m1))).status, 403);

  // Live updates with the token in the address (EventSource cannot send headers).
  const live = await fetch(`${base}/api/mechanic/m1/events?staff_token=${encodeURIComponent(m1.token)}`);
  assert.equal(live.status, 200);
  await live.body.cancel();

  // The voice desk uses the same check, and the signed-in email.
  assert.equal((await post('/api/voice/sessions', { role: 'desk', lang: 'en' }, T(m1))).status, 403);
  assert.equal((await post('/api/voice/sessions', { role: 'desk', lang: 'en' })).status, 401);
  const voice = await post('/api/voice/sessions', { role: 'desk', lang: 'en', deskUser: 'someone-else' }, T(desk));
  assert.equal(voice.status, 200);
});

test('Token checks are cached for a minute; expired, revoked and signed-out tokens are refused', async () => {
  const desk = await login('desk@carfix.demo', PASSWORDS['desk@carfix.demo']);
  const checks = fake.calls.user;
  for (let i = 0; i < 3; i++) assert.equal((await get('/api/desk', T(desk))).status, 200);
  assert.equal(fake.calls.user, checks, 'the sign-in itself counts as the check');

  // A token the server has not seen is checked with Supabase once, then cached.
  const fresh = fake.tokenFor('desk@carfix.demo');
  assert.equal((await get('/api/desk', { 'x-staff-token': fresh })).status, 200);
  assert.equal((await get('/api/desk', { 'x-staff-token': fresh })).status, 200);
  assert.equal(fake.calls.user, checks + 1);

  const expired = fake.tokenFor('desk@carfix.demo', -10);
  const res = await get('/api/desk', { 'x-staff-token': expired });
  assert.equal(res.status, 401);
  assert.equal((await res.json()).code, 'staff_signed_out');

  const revoked = fake.tokenFor('mechanic1@carfix.demo');
  fake.expireToken(revoked);
  assert.equal((await get('/api/mechanic/m1/jobs', { 'x-staff-token': revoked })).status, 401);
  assert.equal((await get('/api/desk', { 'x-staff-token': 'garbage' })).status, 401);

  // Refresh before it runs out, then sign out.
  const renewed = await (await post('/api/staff/refresh', { refreshToken: desk.refreshToken })).json();
  assert.ok(renewed.token && renewed.token !== desk.token);
  assert.equal((await get('/api/desk', T(renewed))).status, 200);
  assert.equal((await post('/api/staff/refresh', { refreshToken: desk.refreshToken })).status, 401, 'a refresh token works once');
  assert.equal((await post('/api/staff/logout', {}, T(renewed))).status, 200);
  assert.equal((await get('/api/desk', T(renewed))).status, 401);
});

test("A mechanic says they can't make it; the desk sees it first and reassigns it", async () => {
  const me = await (await post('/api/me', { phone: '9845033333', city: 'bengaluru' })).json();
  const H = { 'x-customer-token': me.token };
  const date = '2026-12-16';
  const job = bookings.createBooking({ source: 'app', customer: { id: me.customer.id }, codes: ['AC-SVC'], car: { name: 'Maruti Swift', segment: 'hatch' }, city: 'bengaluru', area: { name: 'Jayanagar', zone: 'south' }, slot: { date, startHour: 13 } }).booking;
  const busyOther = bookings.createBooking({ source: 'app', customer: { id: me.customer.id }, codes: ['AC-SVC'], car: { name: 'Maruti Swift', segment: 'hatch' }, city: 'bengaluru', area: { name: 'Jayanagar', zone: 'south' }, slot: { date, startHour: 13 } }).booking;
  const n = job.mechanicId.slice(1);
  const mine = await login(`mechanic${n}@carfix.demo`, PASSWORDS[`mechanic${n}@carfix.demo`]);
  const otherN = busyOther.mechanicId.slice(1);
  const other = await login(`mechanic${otherN}@carfix.demo`, PASSWORDS[`mechanic${otherN}@carfix.demo`]);
  const desk = await login('desk@carfix.demo', PASSWORDS['desk@carfix.demo']);

  // One path (the owner's rule): "I can't make it" in the mechanic app, then the desk's reassign.
  assert.equal((await post(`/api/mechanic/${job.mechanicId}/jobs/${job.id}/accept`, { accept: false }, T(other))).status, 403);
  const released = await post(`/api/mechanic/${job.mechanicId}/jobs/${job.id}/accept`, { accept: false, reason: 'Flat tyre on the bike' }, T(mine));
  assert.equal(released.status, 200);
  assert.equal((await released.json()).job.cantMake.reason, 'Flat tyre on the bike');

  const overview = await (await get('/api/desk', T(desk))).json();
  const waiting = overview.bookings.find((b) => b.id === job.id);
  assert.equal(waiting.needsMechanic, 'cant_make');
  assert.equal(waiting.cantMake.reason, 'Flat tyre on the bike');
  assert.ok(waiting.flags.includes('reassign'));
  const customerSees = (await (await get('/api/me', H)).json()).bookings.find((b) => b.id === job.id);
  assert.deepEqual([customerSees.slot.date, customerSees.slot.startHour], [date, 13], 'the customer keeps their time');

  const choices = (await (await get(`/api/desk/choices?city=bengaluru&area=Jayanagar&zone=south&date=${date}&hour=13&booking=${job.id}`, T(desk))).json()).mechanics;
  assert.ok(!choices.some((c) => c.id === busyOther.mechanicId), 'busy then');
  assert.equal((await post('/api/desk/reassign', { bookingId: job.id, mechanicId: busyOther.mechanicId }, T(desk))).status, 409, 'busy then');
  assert.equal((await post('/api/desk/reassign', { bookingId: job.id, mechanicId: 'm1' }, T(mine))).status, 403, 'only the desk reassigns');
  const pick = choices.find((c) => c.id !== job.mechanicId);
  const assigned = await (await post('/api/desk/reassign', { bookingId: job.id, mechanicId: pick.id }, T(desk))).json();
  assert.equal(assigned.booking.mechanic.id, pick.id);
  assert.equal(assigned.booking.needsMechanic, null);
  assert.ok(!(await (await get(`/api/mechanic/${job.mechanicId}/jobs`, T(mine))).json()).jobs.some((j) => j.id === job.id), 'gone from their list');
  const pickN = pick.id.slice(1);
  const newcomer = await login(`mechanic${pickN}@carfix.demo`, PASSWORDS[`mechanic${pickN}@carfix.demo`]);
  assert.ok((await (await get(`/api/mechanic/${pick.id}/jobs`, T(newcomer))).json()).jobs.some((j) => j.id === job.id));
  assert.ok(await until(async () => (await health()).pending === 0));
  assert.equal(fake.tables.bookings.find((b) => b.id === job.id).mechanic_id, pick.id);
});

test('Too many sign-in attempts for one email are slowed down', async () => {
  let limited = false;
  for (let i = 0; i < 40 && !limited; i++) limited = (await post('/api/staff/login', { email: 'mechanic4@carfix.demo', password: `guess-${i}` })).status === 429;
  assert.ok(limited);
});

test('On shutdown (SIGTERM) the writes still waiting are sent before stopping', async () => {
  fake.failNextWrites(2, 503);
  const me = await (await post('/api/me', { phone: '9845044444', city: 'bengaluru' })).json();
  const result = await app.stop({ flushMs: 5000 });
  assert.deepEqual(result, { ok: true, pending: 0 });
  assert.ok(fake.tables.customers.some((c) => c.id === me.customer.id));
  assert.ok(fake.tables.sessions.some((s) => s.customer_id === me.customer.id));
});
