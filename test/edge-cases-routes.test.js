'use strict';

// The routes the new desk, mechanic and customer screens use for the calendar
// and visit edge cases: settings, holds, callbacks, "customer not here", the
// reason for a price far above the range, "talk to the desk", car history.
const test = require('node:test');
const assert = require('node:assert/strict');
const { bookings } = require('./helpers');
const { start, server, voice } = require('../server/index');

let base;
test.before(async () => {
  const s = await start(0);
  base = `http://127.0.0.1:${s.address().port}`;
});
test.after(() => server.close());

const STAFF = { 'x-staff-pass': 'test-pass' };
const send = (method, path, body, headers = {}) =>
  fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const post = (path, body, headers) => send('POST', path, body, headers);
const get = (path, headers) => fetch(base + path, { headers });

let phones = 0;
async function signedUp() {
  phones += 1;
  const me = await (await post('/api/me', { phone: `97000${String(phones).padStart(5, '0')}`, name: 'Asha', city: 'bengaluru' })).json();
  return { id: me.customer.id, H: { 'x-customer-token': me.token } };
}
const bookFor = (customerId, slot = { date: '2026-12-04', startHour: 11 }) =>
  bookings.createBooking({
    source: 'app',
    customer: { id: customerId },
    lang: 'en',
    problem: 'brakes squeaking',
    codes: ['BRK-SVC'],
    car: { name: 'Hyundai Creta', segment: 'suv' },
    city: 'bengaluru',
    area: { name: 'Koramangala', zone: 'south' },
    slot,
  }).booking;

test('The desk reads and changes the minimum notice; it is in the desk overview too', async () => {
  assert.equal((await get('/api/desk/settings')).status, 401);
  const before = await (await get('/api/desk/settings', STAFF)).json();
  assert.equal(before.settings.minNoticeMinutes, 90);
  const bad = await send('PUT', '/api/desk/settings', { minNoticeMinutes: 5000 }, STAFF);
  assert.equal(bad.status, 400);
  const saved = await (await send('PUT', '/api/desk/settings', { minNoticeMinutes: 120 }, STAFF)).json();
  assert.equal(saved.settings.minNoticeMinutes, 120);
  const desk = await (await get('/api/desk', STAFF)).json();
  assert.equal(desk.settings.minNoticeMinutes, 120);
  assert.ok(Array.isArray(desk.callbacks) && Array.isArray(desk.waiting) && Array.isArray(desk.holds));
  await send('PUT', '/api/desk/settings', { minNoticeMinutes: 90 }, STAFF);
});

test('Held windows show on the desk; a customer gets the next free windows', async () => {
  const c = await signedUp();
  const hold = bookings.holdSlot({ slot: { date: '2026-12-03', startHour: 9 }, city: 'bengaluru', holder: 'route-call' }).hold;
  const holds = await (await get('/api/desk/holds', STAFF)).json();
  assert.ok(holds.holds.some((h) => h.id === hold.id && h.holder === 'route-call'));
  bookings.releaseHoldsFor('route-call');
  const next = await (await get('/api/me/next-slots?count=2', c.H)).json();
  assert.equal(next.slots.length, 2);
  assert.equal(next.minNoticeMinutes, 90);
  assert.equal((await get('/api/me/next-slots')).status, 401);
});

test('"Customer not here" over the route: the booking is missed and the customer can rebook', async () => {
  const c = await signedUp();
  const b = bookFor(c.id);
  const mech = b.mechanicId;
  const notHere = (body = {}) => post(`/api/mechanic/${mech}/jobs/${b.id}/not-here`, body, STAFF);
  assert.equal((await notHere()).status, 409, 'only after arriving');
  await post(`/api/mechanic/${mech}/jobs/${b.id}/status`, { status: 'arrived' }, STAFF);
  const r = await (await notHere({ note: 'Nobody at the gate' })).json();
  assert.equal(r.job.status, 'missed');
  const me = await (await get('/api/me', c.H)).json();
  const mine = me.bookings.find((x) => x.id === b.id);
  assert.equal(mine.notice.key, 'missed');
  assert.equal(mine.notice.action.kind, 'rebook');
  assert.equal(mine.missed.feeCharged, false);
  const desk = await (await get('/api/desk', STAFF)).json();
  assert.ok(desk.bookings.find((x) => x.id === b.id).flags.includes('customer_not_here'));
  const moved = await (await post(`/api/me/bookings/${b.id}/time`, { date: '2026-12-05', startHour: 13 }, c.H)).json();
  assert.equal(moved.booking.status, 'booked');
});

test('A price far above the range needs a reason; "Talk to the desk" reaches the desk, which marks it done', async () => {
  const c = await signedUp();
  const b = bookFor(c.id, { date: '2026-12-04', startHour: 13 });
  const mech = b.mechanicId;
  await post(`/api/mechanic/${mech}/jobs/${b.id}/status`, { status: 'arrived' }, STAFF);
  const jobs = await (await get(`/api/mechanic/${mech}/jobs`, STAFF)).json();
  const job = jobs.jobs.find((j) => j.id === b.id);
  assert.ok(job.priceReasonAbove > 0);
  assert.ok(Array.isArray(job.carHistory));
  const items = [{ label: 'Discs and pads', amount: job.priceReasonAbove + 500 }];
  const refused = await post(`/api/mechanic/${mech}/jobs/${b.id}/final-quote`, { items }, STAFF);
  assert.equal(refused.status, 400);
  const why = await refused.json();
  assert.equal(why.code, 'reason_needed');
  assert.equal(why.limit, job.priceReasonAbove);
  const sent = await post(`/api/mechanic/${mech}/jobs/${b.id}/final-quote`, { items, reason: 'Discs are worn out, both need replacing' }, STAFF);
  assert.equal(sent.status, 200);

  const talk = await (await post(`/api/me/bookings/${b.id}/talk`, {}, c.H)).json();
  assert.equal(talk.booking.deskRequest.state, 'open');
  assert.equal(talk.booking.overRange.reason, 'Discs are worn out, both need replacing');
  let desk = await (await get('/api/desk', STAFF)).json();
  assert.ok(desk.bookings.find((x) => x.id === b.id).flags.includes('customer_wants_desk'));
  assert.equal((await post(`/api/desk/bookings/${b.id}/desk-request-done`, {}, STAFF)).status, 200);
  desk = await (await get('/api/desk', STAFF)).json();
  assert.ok(!desk.bookings.find((x) => x.id === b.id).flags.includes('customer_wants_desk'));
});

test('Callbacks: tickets the voice queue kept as a callback show with the number, problem and wait; "Done" marks them', async () => {
  const queue = voice.gateway.queue;
  const packet = { callId: 'cb-call', customer: { name: 'Ravi', phone: '9845011111' }, summary: 'Car will not start', startedAt: Date.now() - 60_000 };
  const { ticketId } = queue.enqueue({ kind: 'caller_asked', lang: 'en', packet, callId: 'cb-call' });
  let list = await (await get('/api/desk/callbacks', STAFF)).json();
  assert.ok(list.waiting.some((t) => t.ticketId === ticketId), 'a caller waiting now');
  queue.cancel(ticketId, 'callback');
  list = await (await get('/api/desk/callbacks', STAFF)).json();
  const row = list.callbacks.find((t) => t.ticketId === ticketId);
  assert.equal(row.phone, '9845011111');
  assert.equal(row.problem, 'Car will not start');
  assert.equal(row.calledAt, packet.startedAt);
  assert.equal(typeof row.waitedMs, 'number');
  assert.equal(row.done, null);
  assert.equal((await post(`/api/desk/callbacks/${ticketId}/done`, {}, STAFF)).status, 200);
  list = await (await get('/api/desk/callbacks', STAFF)).json();
  assert.ok(list.callbacks.find((t) => t.ticketId === ticketId).done);
  assert.equal((await post('/api/desk/callbacks/tk_nope/done', {}, STAFF)).status, 404);
  assert.equal((await get('/api/desk/callbacks')).status, 401);
});

test('A customer screen hears "slots" when a window is held, so an open calendar can look again', async () => {
  const c = await signedUp();
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/me/events?token=${encodeURIComponent(c.H['x-customer-token'])}`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  await reader.read(); // the retry line
  const hold = bookings.holdSlot({ slot: { date: '2026-12-06', startHour: 9 }, city: 'bengaluru', holder: 'sse-call' }).hold;
  let text = '';
  while (!text.includes('"slots"')) text += new TextDecoder().decode((await reader.read()).value);
  assert.match(text, /"type":"slots"/);
  bookings.releaseHold(hold.id);
  ctrl.abort();
});
