'use strict';

// Bookings: times, mechanics, the visit fee, changes, and reminders.
const test = require('node:test');
const assert = require('node:assert/strict');
const { bookings, customer, play, booked, MORNING } = require('./helpers');

const area = { name: 'Koramangala', zone: 'south' };
const book = (who, slot = bookings.findSlot({ city: 'bengaluru', area, at: MORNING })) =>
  bookings.createBooking({
    source: 'app',
    customer: { id: who.customer.id },
    lang: 'en',
    problem: 'brakes squeaking',
    codes: ['BRK-SVC'],
    car: { name: 'Hyundai Creta', segment: 'suv' },
    city: 'bengaluru',
    area,
    slot,
  });

// The test clock is 1 Dec 2026, 11 am in India.
const startsAt = (date, hour) => Date.parse(`${date}T${String(hour).padStart(2, '0')}:00:00+05:30`);
const isDue = (id) => bookings.dueReminders().some((b) => b.id === id);

test('Only jobs that need a check first carry the ₹299 visit fee, paid at the visit', () => {
  const fixed = bookings.estimate({ codes: ['BRK-SVC'], segment: 'sedan', city: 'chennai' });
  assert.equal(fixed.kind, 'fixed');
  assert.equal(fixed.visitFee, 0);
  assert.ok(fixed.low < fixed.high);
  const inspect = bookings.estimate({ codes: ['ENG-DIAG'], segment: 'sedan', city: 'chennai' });
  assert.equal(inspect.kind, 'inspect');
  assert.equal(inspect.visitFee, 299);
  assert.equal(bookings.policy.visitFeeWhen, 'at_visit');
});

test('The first free time is after the notice the garage needs, in a two-hour window', () => {
  const slot = bookings.findSlot({ city: 'bengaluru', area, at: MORNING });
  assert.ok(bookings.policy.slotStarts.includes(slot.startHour));
  assert.ok(startsAt(slot.date, slot.startHour) > MORNING.getTime(), 'never in the past');
  assert.match(bookings.slotLabel('en', slot, MORNING), /^(today|tomorrow), /);
  assert.match(bookings.slotLabel('ta', { date: '2026-12-09', startHour: 9 }, MORNING), /9/);
});

test('Sign-up: a 10-digit Indian mobile, a city we serve, or a city saved for later', () => {
  assert.equal(bookings.signUp({ phone: '12345', city: 'bengaluru' }).status, 400);
  // Nothing is required: the call finds out where the car is.
  const quiet = bookings.signUp({});
  assert.ok(quiet.token);
  assert.equal(quiet.customer.phone, null);
  assert.equal(quiet.customer.city, null);
  const before = bookings.notServiceableList().length;
  const later = bookings.signUp({ phone: '9845012346', otherCity: 'Lucknow' });
  assert.equal(later.notServed, true);
  assert.equal(bookings.notServiceableList().length, before + 1);
  const ok = bookings.signUp({ phone: '+91 98450 12347', city: 'bengaluru' });
  assert.equal(ok.customer.phone, '9845012347');
  assert.equal(bookings.customerByToken(ok.token).id, ok.customer.id);
  assert.equal(bookings.customerByToken('not-a-token'), null);
  // The same number signs in to the same customer, and keeps the city.
  const again = bookings.signUp({ phone: '9845012347' });
  assert.equal(again.customer.id, ok.customer.id);
  assert.equal(again.customer.city, 'bengaluru');
});

test('The number after booking: added to the account, or joining the one that has it', async () => {
  // A phone that called without signing up, then adds a new number.
  const fresh = bookings.signUp({});
  const s = await play('en', ['my brakes are squeaking', 'Creta', 'Koramangala', 'yes'], { customer: bookings.publicCustomer(bookings.customerByToken(fresh.token)) });
  assert.ok(booked(s), 'booked (the call then asks "anything else?")');
  assert.equal(bookings.updateCustomer(fresh.customer.id, { phone: '123' }).status, 400);
  const added = bookings.updateCustomer(fresh.customer.id, { phone: '9845012350', name: 'Ravi' });
  assert.equal(added.customer.phone, '9845012350');
  assert.equal(bookings.getBooking(s.agent.booking.id).customer.phone, '9845012350', 'the mechanic sees the number');

  // Another phone with no account books, then gives a number that already has one: it joins it.
  const owner = bookings.signUp({ phone: '9845012351', city: 'bengaluru' });
  const guest = bookings.signUp({});
  const g = await play('en', ['need a general service', 'Swift', 'Indiranagar', 'yes'], { customer: bookings.publicCustomer(bookings.customerByToken(guest.token)) });
  const joined = bookings.updateCustomer(guest.customer.id, { phone: '9845012351' });
  assert.equal(joined.customer.id, owner.customer.id);
  assert.equal(bookings.customerByToken(guest.token).id, owner.customer.id, 'this phone is now signed in to that account');
  assert.ok(bookings.bookingsForCustomer(owner.customer.id).some((b) => b.id === g.agent.booking.id), 'the booking moved across');
  assert.equal(bookings.getCustomer(guest.customer.id), null);
});

test('A full window goes to the next free one, never double-booking a mechanic', () => {
  const who = customer();
  const date = '2026-12-04';
  const made = [];
  for (let i = 0; i < 40; i++) {
    const r = book(who, { date, startHour: 9 });
    if (r.error) {
      assert.equal(r.error, 'slot_taken');
      assert.ok(r.next, 'offers the next free time');
      break;
    }
    made.push(r.booking);
  }
  assert.ok(made.length >= 2, 'more than one mechanic can take a window');
  const mechanics = made.map((b) => b.mechanicId);
  assert.equal(new Set(mechanics).size, mechanics.length, 'one job per mechanic per window');
});

test('Moving a visit keeps the same mechanic when they are free; cancelling frees the time', () => {
  const who = customer();
  const { booking } = book(who);
  const date = '2026-12-05';
  const moved = bookings.reschedule(booking.id, { date, startHour: 15 }, 'customer', who.customer.id);
  assert.equal(moved.booking.slot.date, date);
  assert.equal(moved.booking.mechanicId, booking.mechanicId);
  assert.equal(bookings.reschedule(booking.id, { date, startHour: 15 }, 'customer', 'someone-else').status, 404);
  const gone = bookings.cancel(booking.id, 'customer', who.customer.id);
  assert.equal(gone.booking.status, 'cancelled');
  assert.equal(bookings.reschedule(booking.id, { date, startHour: 11 }, 'customer', who.customer.id).status, 409);
});

test('One reminder per booking, only when the visit is close and still unconfirmed', () => {
  const who = customer();
  const { booking } = book(who);
  const start = startsAt(booking.slot.date, booking.slot.startHour);
  const hours = bookings.policy.reminderHoursBefore;
  bookings.setClock(() => new Date(start - (hours + 1) * 3600e3));
  assert.equal(isDue(booking.id), false, 'too early');
  bookings.setClock(() => new Date(start - (hours - 1) * 3600e3));
  assert.equal(isDue(booking.id), true);
  const { ring } = bookings.ring(booking.id, 'auto');
  assert.equal(isDue(booking.id), false, 'only once');
  bookings.ringEnded(ring.id, 'declined');
  assert.equal(bookings.getBooking(booking.id).status, 'booked', 'a missed reminder changes nothing');
  bookings.setClock(() => MORNING);
});
