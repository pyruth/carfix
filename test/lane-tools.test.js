'use strict';

// server/voice/lane-tools.js: every price, time and booking the Gemini lane may say
// comes from our own code, on call.js's own call. In-memory database, no keys.

const test = require('node:test');
const assert = require('node:assert/strict');
const { call, bookings, customer } = require('./helpers');
const pricing = require('../server/pricing');
const { createLaneTools, dayOffset, systemInstruction, DECLARATIONS } = require('../server/voice/lane-tools');

const quiet = { info() {}, warn() {}, error() {} };

function fresh({ lang = 'en', who = null } = {}) {
  const r = call.startCall({ lang, customer: who });
  const events = { transfer: null, end: 0 };
  const t = createLaneTools({ callId: r.callId, onTransfer: (x) => (events.transfer = x), onEnd: () => events.end++, log: quiet });
  return { t, c: call.getCall(r.callId), events, callId: r.callId };
}

test('Declarations: the eight tools, each a Gemini function declaration', () => {
  assert.deepEqual(
    DECLARATIONS.map((d) => d.name),
    ['identify_problem', 'identify_car', 'check_area', 'get_quote', 'find_slots', 'book_visit', 'transfer_to_desk', 'end_call'],
  );
  for (const d of DECLARATIONS) assert.equal(d.parameters.type, 'OBJECT');
  assert.match(systemInstruction('en'), /Hello, this is CarFix\. What's the problem with your car\?/);
  assert.match(systemInstruction('ta'), /Tanglish/);
});

test('A whole booking through the tools: problem, car, area, quote, slots, booking; all from our code', () => {
  const { t, c } = fresh();
  const p = t.run('identify_problem', { description: 'my brakes squeak when I stop' });
  assert.equal(p.ok, true);
  assert.equal(p.jobs[0].code, 'BRK-SVC');
  assert.equal(p.say_language, 'en');
  assert.equal(c.job, 'BRK-SVC');
  assert.equal(c.step, 'car');

  const car = t.run('identify_car', { said: 'Maruti Swift 2017' });
  assert.equal(car.car, 'Maruti Swift');
  assert.equal(c.car.segment, 'hatchback');
  const area = t.run('check_area', { said: 'Indiranagar' });
  assert.equal(area.served, true);
  assert.equal(c.area.city, 'bengaluru');

  const q = t.run('get_quote');
  const est = bookings.estimate({ codes: ['BRK-SVC'], segment: 'hatchback', city: 'bengaluru' });
  assert.equal(q.kind, 'fixed');
  assert.equal(q.low, `₹${new Intl.NumberFormat('en-IN').format(est.low)}`);
  assert.equal(q.high, `₹${new Intl.NumberFormat('en-IN').format(est.high)}`);

  const s = t.run('find_slots', {});
  assert.equal(s.ok, true);
  assert.equal(s.slots.length, 3);
  // Full labels: the weekday and date (the clock is 1 December 2026, a Tuesday).
  assert.match(s.slots[0].label, /(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),? \d+ December/);
  const held = bookings.activeHolds().filter((h) => h.holder === c.id);
  assert.equal(held.length, 3);

  t.heard('Yes, book the second one.');
  const b = t.run('book_visit', { slot_id: s.slots[1].slot_id });
  assert.equal(b.ok, true);
  assert.match(b.booking_id, /^CF/);
  assert.ok(b.mechanic);
  assert.equal(b.slot, s.slots[1].label);
  assert.equal(c.booking.id, b.booking_id);
  assert.equal(c.bookingsMade.length, 1);
  assert.equal(c.step, 'anythingElse');
  const saved = bookings.getBooking(b.booking_id);
  assert.equal(saved.car.name, 'Maruti Swift');
  // A second booking for the same car right after is refused (a second car needs identify_car first).
  t.heard('yes');
  assert.equal(t.run('book_visit', { slot_id: s.slots[0].slot_id }).ok, false);
});

test('Problems are added, not replaced; an emergency, a complaint or complex work says transfer', () => {
  const { t, c } = fresh();
  t.run('identify_problem', { description: 'the AC is not cooling' });
  t.run('identify_problem', { description: 'and the brakes squeak' });
  assert.deepEqual(c.jobs, ['AC-SVC', 'BRK-SVC']);
  const e = t.run('identify_problem', { description: 'there is smoke coming from the bonnet' });
  assert.equal(e.emergency, true);
  assert.match(e.action, /transfer_to_desk with reason emergency/);
  assert.equal(fresh().t.run('identify_problem', { description: 'I want to talk to a person' }).wants_person, true);
  // Not one of our jobs: ask again in other words; Gemini's own pick from our list is used when the rules find none.
  const miss = fresh().t.run('identify_problem', { description: 'it feels strange' });
  assert.equal(miss.found, false);
  const picked = fresh().t.run('identify_problem', { description: 'it feels strange', job_code: 'gen-inspect' });
  assert.equal(picked.jobs[0].code, 'GEN-INSPECT');
  assert.equal(picked.jobs[0].needs_inspection, true);
});

test('The car: three misses mark it Unclear and the quote is the range across all sizes', () => {
  const { t, c } = fresh();
  t.run('identify_problem', { description: 'my brakes squeak' });
  assert.equal(t.run('identify_car', { said: 'the blue one' }).tries, 1);
  assert.equal(t.run('identify_car', { said: 'I do not know' }).tries, 2);
  const third = t.run('identify_car', { said: 'umm' });
  assert.equal(third.car, 'Unclear');
  assert.equal(c.car.unclear, true);
  t.run('check_area', { said: 'Koramangala' });
  const q = t.run('get_quote');
  const all = Object.keys(pricing.catalogue.segments).map((segment) => bookings.estimate({ codes: ['BRK-SVC'], segment, city: 'bengaluru' }));
  assert.equal(q.low, `₹${new Intl.NumberFormat('en-IN').format(Math.min(...all.map((e) => e.low)))}`);
  assert.equal(q.high, `₹${new Intl.NumberFormat('en-IN').format(Math.max(...all.map((e) => e.high)))}`);
  assert.equal(q.car_unclear, true);
  // Just the size: the price follows it.
  const s = fresh();
  assert.equal(s.t.run('identify_car', { said: 'an SUV' }).segment, 'suv');
});

test('Areas: Bengaluru only. Another city is told so and saved for the team; nothing is quoted', () => {
  const before = bookings.notServiceableList().length;
  const { t, c } = fresh();
  t.run('identify_problem', { description: 'battery is dead' });
  t.run('identify_car', { said: 'Hyundai Creta' });
  const r = t.run('check_area', { said: 'Gomti Nagar', city: 'Lucknow' });
  assert.equal(r.served, false);
  assert.match(r.action, /Bengaluru/);
  assert.equal(c.notServed, true);
  assert.equal(bookings.notServiceableList().length, before + 1);
  assert.equal(t.run('get_quote').ok, false);
  // An area we do not know, with no city: taken as Bengaluru, as call.js does.
  const u = fresh();
  assert.equal(u.t.run('check_area', { said: 'Some New Layout' }).served, true);
  assert.equal(u.c.area.known, false);
});

test('Guards: no quote before problem, car and area; no slots before a quote; an unknown slot id is refused', () => {
  const { t } = fresh();
  assert.deepEqual(t.run('get_quote').missing, ['problem', 'car', 'area']);
  t.run('identify_problem', { description: 'flat tyre' });
  t.run('identify_car', { said: 'Honda City' });
  t.run('check_area', { said: 'Jayanagar' });
  assert.equal(t.run('find_slots').ok, false);
  t.run('get_quote');
  t.run('find_slots', { day: 'tomorrow', part: 'morning' });
  assert.equal(t.run('book_visit', { slot_id: 'nope' }).error, 'unknown_slot');
  assert.equal(t.run('no_such_tool').error, 'unknown_tool');
});

test('Inspection jobs: the visit fee, never a made-up price', () => {
  const { t } = fresh({ lang: 'ta' });
  t.run('identify_problem', { description: 'engine warning light is on', job_code: 'ENG-DIAG' });
  t.run('identify_car', { said: 'Hyundai i20' });
  t.run('check_area', { said: 'Whitefield' });
  const q = t.run('get_quote');
  assert.equal(q.kind, 'inspect');
  assert.equal(q.visit_fee, `₹${bookings.policy.visitFee}`);
  assert.equal(q.low, undefined);
  assert.equal(q.say_language, 'ta');
  // Slot labels in the caller's language.
  const s = t.run('find_slots', { day: 'tomorrow' });
  assert.match(s.slots[0].label, /[஀-௿]/);
});

test('transfer_to_desk marks the call handed over as call.js does; nothing else runs after it', () => {
  const who = customer().customer;
  const { t, c, events } = fresh({ who });
  t.run('identify_problem', { description: 'my brakes squeak' });
  const r = t.run('transfer_to_desk', { reason: 'complaint', note: 'Unhappy with the last visit' });
  assert.equal(r.transferred, true);
  assert.deepEqual(events.transfer, { reason: 'complaint', note: 'Unhappy with the last visit' });
  assert.equal(c.status, 'handoff');
  assert.equal(c.handoffReason, 'complaint');
  assert.match(c.handoffNote, /Unhappy with the last visit.*Likely job: brake/i);
  assert.equal(call.callStatus(c.id).agent.status, 'handoff');
  assert.equal(t.run('get_quote').error, 'transferred');
  assert.equal(t.run('end_call').ok, true);
  assert.equal(events.end, 1);
});

test('Days the caller names: today, tomorrow, a weekday, a date', () => {
  assert.equal(dayOffset('today', bookings), 0);
  assert.equal(dayOffset('Tomorrow', bookings), 1);
  assert.equal(dayOffset('', bookings), null);
  const wd = dayOffset('friday', bookings);
  assert.ok(wd >= 0 && wd < 7);
  assert.equal(dayOffset(bookings.addDays(bookings.istDate(), 3), bookings), 3);
});
