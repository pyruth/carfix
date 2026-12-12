'use strict';

// Bengaluru's four mechanics: jobs shared out fairly, full days, "can't make it" and the desk's reassign.
const test = require('node:test');
const assert = require('node:assert/strict');
const { bookings, customer, MORNING } = require('./helpers');

const area = { name: 'Koramangala', zone: 'south' };
const book = (who, slot, where = area) =>
  bookings.createBooking({
    source: 'app',
    customer: { id: who.customer.id },
    lang: 'en',
    problem: 'brakes squeaking',
    codes: ['BRK-SVC'],
    car: { name: 'Hyundai Creta', segment: 'suv' },
    city: 'bengaluru',
    area: where,
    slot,
  });

test.beforeEach(() => bookings.useDatabase(':memory:'));

test('Bengaluru has exactly four mechanics, m1 to m4, each covering the whole city', () => {
  const team = bookings.mechanicList('bengaluru');
  assert.deepEqual(team.map((m) => m.id).sort(), ['m1', 'm2', 'm3', 'm4']);
  for (const m of team) assert.match(m.firstName, /^[A-Z][a-z]+$/);
  // Areas at opposite ends of the city both get the same four.
  const who = customer();
  const north = book(who, { date: '2026-12-08', startHour: 9 }, { name: 'Hebbal', zone: 'north' }).booking;
  const east = book(who, { date: '2026-12-08', startHour: 11 }, { name: 'Whitefield', zone: 'east' }).booking;
  for (const b of [north, east]) assert.ok(['m1', 'm2', 'm3', 'm4'].includes(b.mechanicId));
  // Other cities keep their sample mechanics: two per garage.
  assert.ok(bookings.mechanicList('chennai').length > 4);
});

test('A new booking goes to the free mechanic with the fewest open jobs that day', () => {
  const who = customer();
  const date = '2026-12-09';
  // Four windows in one day: each goes to someone with no job yet that day.
  const first = [9, 11, 13, 15].map((hour) => book(who, { date, startHour: hour }).booking);
  assert.deepEqual(first.map((b) => b.mechanicId).sort(), ['m1', 'm2', 'm3', 'm4'], 'four jobs, one each');
  const more = [17, 9, 11, 13].map((hour) => book(who, { date: hour === 17 ? date : '2026-12-10', startHour: hour }).booking);
  // The 5th job that day goes to whoever has the fewest that day (all have one): fewest overall, then id.
  assert.equal(more[0].mechanicId, 'm1');
  // Next day: m1 now has the most jobs overall, so the others are picked first.
  assert.notEqual(more[1].mechanicId, 'm1');
  const counts = {};
  for (const b of [...first, ...more]) counts[b.mechanicId] = (counts[b.mechanicId] || 0) + 1;
  assert.deepEqual(Object.values(counts).sort(), [2, 2, 2, 2], 'eight jobs, two each');
});

test('With four mechanics and five windows, a day holds 20 visits; then the next free day is offered', () => {
  const who = customer();
  const date = '2026-12-11';
  for (const hour of bookings.policy.slotStarts) {
    for (let i = 0; i < 4; i++) assert.ok(book(who, { date, startHour: hour }).booking, `${hour} #${i + 1}`);
    const full = book(who, { date, startHour: hour });
    assert.equal(full.error, 'slot_taken', 'a fifth visit in one window');
    assert.ok(full.next, 'with the next free time');
  }
  assert.equal(bookings.findSlot({ city: 'bengaluru', area, date }), null, 'nothing left that day');
  const next = bookings.findSlot({ city: 'bengaluru', area, after: { date, startHour: 9 } });
  assert.equal(next.date, '2026-12-12');
  assert.equal(next.startHour, 9);
  const week = bookings.freeWindows({ city: 'bengaluru', area, from: date, days: 2 });
  assert.ok(week[0].windows.every((w) => !w.free), 'the full day shows no free time');
  assert.ok(week[1].windows.every((w) => w.free), 'the next day is open');
});

// One path for "can't make it" (the owner's rule): the mechanic's "I can't make it" in the app
// (acceptJob false) puts it back on the desk's board, and the desk's reassign gives it to someone else.
test("A mechanic who can't make it sends the job back to the desk; the desk gives it to a free mechanic", () => {
  const who = customer();
  const date = '2026-12-14';
  const job = book(who, { date, startHour: 11 }).booking;
  const other = book(who, { date, startHour: 11 }).booking; // a second mechanic is busy then
  const mine = job.mechanicId;

  assert.equal(bookings.acceptJob(job.id, other.mechanicId, false).status, 404, 'only the mechanic on the job');
  const back = bookings.acceptJob(job.id, mine, false, 'Bike broke down').booking;
  assert.deepEqual(back.slot, { date, startHour: 11 }, 'the customer keeps their time');
  assert.equal(back.cantMake.reason, 'Bike broke down');
  assert.equal(back.cantMake.urgent, false, 'two weeks away: not urgent');
  assert.equal(back.notice, null, 'the customer is not told yet');

  const desk = bookings.deskView(back);
  assert.equal(desk.needsMechanic, 'cant_make');
  assert.ok(desk.flags.includes('reassign'));
  const choices = bookings.mechanicChoices({ city: 'bengaluru', area, date, startHour: 11, exceptBookingId: job.id });
  assert.ok(!choices.some((c) => c.id === other.mechanicId), 'busy at that time');
  const free = choices.filter((c) => c.id !== mine);
  assert.equal(free.length, 2);

  assert.equal(bookings.reassign(job.id, other.mechanicId, 'Meena').status, 409);
  assert.equal(bookings.reassign(job.id, 'nobody', 'Meena').status, 400);
  const moved = bookings.reassign(job.id, free[0].id, 'Meena').booking;
  assert.equal(moved.mechanicId, free[0].id);
  assert.equal(moved.cantMake, null);
  assert.equal(bookings.deskView(moved).needsMechanic, null, 'waits for the new mechanic to accept, not for the desk');
  assert.ok(bookings.bookingsForMechanic(free[0].id).some((j) => j.id === job.id));
  assert.ok(!bookings.bookingsForMechanic(mine).some((j) => j.id === job.id), 'gone from their list');
  assert.ok(moved.history.some((h) => /can't make it/.test(h.text)) && moved.history.some((h) => /Meena gave the job to/.test(h.text)));
});

test("Can't make it within 3 hours of the visit: urgent on the desk, and the customer is told", () => {
  const who = customer();
  const today = MORNING.toISOString().slice(0, 10);
  const slot = bookings.findSlot({ city: 'bengaluru', area, date: today });
  assert.ok(slot && slot.date === today, 'a time later today');
  const job = book(who, { date: slot.date, startHour: slot.startHour }).booking;
  assert.ok(slot.startHour <= 14, 'within 3 hours of 11 am');
  const back = bookings.acceptJob(job.id, job.mechanicId, false).booking;
  assert.equal(back.cantMake.urgent, true);
  assert.ok(bookings.deskView(back).flags.includes('urgent_reassign'));
  assert.equal(bookings.customerView(back).notice.key, 'mechanicChanged');
  const pick = bookings.mechanicChoices({ city: 'bengaluru', area, date: slot.date, startHour: slot.startHour, exceptBookingId: job.id }).find((c) => c.id !== job.mechanicId);
  const moved = bookings.reassign(job.id, pick.id, 'Meena').booking;
  assert.equal(bookings.customerView(moved).notice.key, 'mechanicConfirmed', 'then who is coming');
  assert.match(bookings.customerView(moved).notice.text, new RegExp(pick.firstName));
});

test('A job already under way cannot be handed back', () => {
  const who = customer();
  const job = book(who, { date: '2026-12-15', startHour: 9 }).booking;
  bookings.mechanicStatus(job.id, job.mechanicId, 'arrived');
  assert.equal(bookings.acceptJob(job.id, job.mechanicId, false).status, 409);
});

test('The clock: tests run at 11 am on 1 Dec', () => {
  assert.equal(MORNING.toISOString(), '2026-12-01T05:30:00.000Z');
});
