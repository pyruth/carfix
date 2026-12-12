'use strict';

// Edge cases on the booking calendar and the visit (docs/edge-cases-plan.md):
// slot holds (rows 11, 14), minimum notice (15), customer not here (18),
// price far above the range (25), each car's history (26), the desk's callbacks (24, server side).
const test = require('node:test');
const assert = require('node:assert/strict');
const { bookings, customer, MORNING } = require('./helpers');
const messages = require('../server/messages');

const city = 'bengaluru';
const area = { name: 'Koramangala', zone: 'south' };
const DAY = '2026-12-05'; // four days after the test clock (1 Dec, 11 am IST)
const TEAM = ['m1', 'm2', 'm3', 'm4'];

const book = (who, slot, extra = {}) =>
  bookings.createBooking({
    source: 'app',
    customer: who ? { id: who.customer.id } : null,
    lang: 'en',
    problem: 'brakes squeaking',
    codes: ['BRK-SVC'],
    car: { name: 'Hyundai Creta', segment: 'suv' },
    city,
    area,
    slot,
    ...extra,
  });

const at = (ms) => () => new Date(ms);
function fresh() {
  bookings.useDatabase(':memory:');
  bookings.setClock(() => MORNING);
  bookings.setSettings({ minNoticeMinutes: 90 });
}

/* ---------- holds ---------- */

test('Two callers race for the last window: the first holds it, the second hears the next one', () => {
  fresh();
  for (const id of ['m1', 'm2', 'm3']) assert.ok(book(customer(), { date: DAY, startHour: 9, mechanicId: id }).booking);
  const a = bookings.holdSlot({ slot: { date: DAY, startHour: 9 }, city, area, holder: 'call-A' });
  assert.ok(a.hold, 'the first caller gets it');
  assert.equal(a.hold.mechanicId, 'm4');
  assert.equal(a.hold.date, DAY);
  assert.equal(a.hold.startHour, 9);
  assert.ok(a.hold.expiresAt > MORNING.getTime());

  const b = bookings.holdSlot({ slot: { date: DAY, startHour: 9 }, city, area, holder: 'call-B' });
  assert.equal(b.error, 'slot_taken');
  assert.ok(b.next, 'the second caller is offered the next free window');
  assert.ok(b.next.date > DAY || b.next.startHour > 9 || b.next.date < DAY);
  // Booking it without a hold fails too: the window is held by someone else.
  const late = book(customer(), { date: DAY, startHour: 9 }, { callId: 'call-B' });
  assert.equal(late.error, 'slot_taken');
  // The holder asking again just renews its own hold.
  assert.equal(bookings.holdSlot({ slot: { date: DAY, startHour: 9 }, city, area, holder: 'call-A' }).hold.id, a.hold.id);
});

test('A held window is busy for everyone else: findSlot, freeWindows, nextFreeSlots and reschedule', () => {
  fresh();
  for (const id of TEAM) assert.ok(bookings.holdSlot({ slot: { date: DAY, startHour: 13, mechanicId: id }, city, area, holder: `call-${id}` }).hold);
  // Nobody else is offered 1 pm that day…
  const there = bookings.findSlot({ city, area, date: DAY, part: 'afternoon' });
  assert.equal(there.startHour, 15);
  const windows = bookings.freeWindows({ city, area, from: DAY, days: 1 })[0].windows;
  assert.equal(windows.find((w) => w.startHour === 13).free, false);
  assert.equal(windows.find((w) => w.startHour === 15).free, true);
  assert.ok(!bookings.nextFreeSlots({ city, area, from: DAY, count: 5 }).some((s) => s.date === DAY && s.startHour === 13));
  // …but a holder still sees its own hold as free.
  assert.equal(bookings.findSlot({ city, area, date: DAY, part: 'afternoon', holder: 'call-m1' }).startHour, 13);
  // Moving a visit into the held window is refused.
  const b = book(customer(), { date: DAY, startHour: 9 }).booking;
  const who = b.customer.id;
  assert.match(bookings.reschedule(b.id, { date: DAY, startHour: 13 }, 'customer', who).error, /just taken/);
  assert.ok(bookings.reschedule(b.id, { date: DAY, startHour: 15 }, 'customer', who).booking);
});

test('A hold expires by itself, and a call that hangs up lets its holds go', () => {
  fresh();
  for (const id of TEAM) bookings.holdSlot({ slot: { date: DAY, startHour: 11, mechanicId: id }, city, area, holder: id === 'm4' ? 'call-X' : `other-${id}`, ttlMs: 60_000 });
  assert.equal(bookings.holdSlot({ slot: { date: DAY, startHour: 11 }, city, area, holder: 'call-Y' }).error, 'slot_taken');

  // Hang up: call-X's window is free again at once.
  assert.equal(bookings.releaseHoldsFor('call-X').released, 1);
  assert.equal(bookings.releaseHoldsFor('call-X').released, 0, 'safe to call twice');
  const y = bookings.holdSlot({ slot: { date: DAY, startHour: 11 }, city, area, holder: 'call-Y' });
  assert.equal(y.hold.mechanicId, 'm4');
  assert.equal(bookings.releaseHold(y.hold.id).released, 1);
  assert.equal(bookings.releaseHold(y.hold.id).released, 0, 'releaseHold is idempotent');

  // A minute later every hold has run out.
  bookings.setClock(at(MORNING.getTime() + 61_000));
  try {
    assert.equal(bookings.activeHolds().length, 0);
    assert.ok(bookings.holdSlot({ slot: { date: DAY, startHour: 11 }, city, area, holder: 'call-Z' }).hold);
  } finally {
    bookings.setClock(() => MORNING);
  }
});

test('createBooking with a hold books that mechanic; an expired hold falls back to the re-check', () => {
  fresh();
  const who = customer();
  const h1 = bookings.holdSlot({ slot: { date: DAY, startHour: 15, mechanicId: 'm3' }, city, area, holder: 'call-1' }).hold;
  const r1 = book(who, { date: DAY, startHour: 15 }, { holdId: h1.id, callId: 'call-1' });
  assert.equal(r1.booking.mechanicId, 'm3');
  assert.ok(!bookings.activeHolds().some((h) => h.id === h1.id), 'the hold is used up');

  // The caller's own hold counts even without the id (same call, same window).
  const h2 = bookings.holdSlot({ slot: { date: DAY, startHour: 17, mechanicId: 'm2' }, city, area, holder: 'call-2' }).hold;
  assert.equal(book(who, { date: DAY, startHour: 17 }, { callId: 'call-2' }).booking.mechanicId, h2.mechanicId);

  // Expired: booked anyway when someone is free, by today's re-check.
  const h3 = bookings.holdSlot({ slot: { date: DAY, startHour: 9 }, city, area, holder: 'call-3', ttlMs: 5_000 }).hold;
  bookings.setClock(at(MORNING.getTime() + 10_000));
  try {
    const r3 = book(who, { date: DAY, startHour: 9 }, { holdId: h3.id, callId: 'call-3' });
    assert.ok(r3.booking);
  } finally {
    bookings.setClock(() => MORNING);
  }
  // Holds are checked like bookings.
  assert.equal(bookings.holdSlot({ slot: { date: 'x', startHour: 9 }, city, holder: 'h' }).error, 'bad_slot');
  assert.equal(bookings.holdSlot({ slot: { date: DAY, startHour: 9 }, city: 'chennai', holder: 'h' }).error, 'not_served');
  assert.equal(bookings.holdSlot({ slot: { date: DAY, startHour: 9 }, city }).error, 'no_holder');
});

test('100 callers at once against 4 mechanics x 5 windows: exactly 20 holds, 20 bookings, nobody double-booked', async () => {
  fresh();
  const hours = bookings.policy.slotStarts;
  assert.equal(hours.length, 5);
  const attempts = Array.from({ length: 100 }, (_, i) =>
    Promise.resolve().then(() => ({ holder: `call-${i}`, r: bookings.holdSlot({ slot: { date: DAY, startHour: hours[i % 5] }, city, area, holder: `call-${i}` }) })),
  );
  const results = await Promise.all(attempts);
  const won = results.filter((x) => x.r.hold);
  const lost = results.filter((x) => x.r.error);
  assert.equal(won.length, 20);
  assert.equal(lost.length, 80);
  assert.ok(lost.every((x) => x.r.error === 'slot_taken'));
  const keys = new Set(won.map((x) => `${x.r.hold.mechanicId}|${x.r.hold.date}|${x.r.hold.startHour}`));
  assert.equal(keys.size, 20, 'every hold is a different mechanic window');

  const booked = await Promise.all(won.map((x) => Promise.resolve().then(() => book(customer(), { date: DAY, startHour: x.r.hold.startHour }, { holdId: x.r.hold.id, callId: x.holder }))));
  assert.ok(booked.every((b) => b.booking));
  const windows = new Set(booked.map((b) => `${b.booking.mechanicId}|${b.booking.slot.date}|${b.booking.slot.startHour}`));
  assert.equal(windows.size, 20, 'no double booking');
  // The day is full now: nobody else gets it.
  assert.equal(book(customer(), { date: DAY, startHour: 9 }).error, 'slot_taken');
  assert.equal(bookings.findSlot({ city, area, date: DAY }), null);
});

test('nextFreeSlots: the next N free windows, today first, narrowed by day and part', () => {
  fresh();
  const list = bookings.nextFreeSlots({ city, area });
  assert.equal(list.length, 3);
  // 11 am now with 90 minutes' notice: today 1 pm, 3 pm, 5 pm.
  assert.deepEqual(list.map((s) => [s.date, s.startHour]), [['2026-12-01', 13], ['2026-12-01', 15], ['2026-12-01', 17]]);
  assert.match(list[0].label, /^today/);
  assert.ok(list[0].mechanicId && list[0].garageId);
  const tomorrowMorning = bookings.nextFreeSlots({ city, area, day: 1, part: 'morning', count: 5 });
  assert.deepEqual(tomorrowMorning.map((s) => s.startHour), [9, 11]);
  const after = bookings.nextFreeSlots({ city, area, from: { date: '2026-12-01', startHour: 17 }, count: 1 });
  assert.deepEqual([after[0].date, after[0].startHour], ['2026-12-02', 9]);
  assert.equal(bookings.nextFreeSlots({ city, area, from: DAY, count: 1 })[0].date, DAY);
  assert.deepEqual(bookings.nextFreeSlots({ city: 'chennai', area }), []);
});

test('Every hold and booking change is announced, so open calendars and desks update at once', () => {
  fresh();
  const seen = [];
  const listen = (e) => seen.push(e.type);
  bookings.events.on('change', listen);
  try {
    const h = bookings.holdSlot({ slot: { date: DAY, startHour: 9 }, city, area, holder: 'call-ev' }).hold;
    assert.ok(seen.includes('slots'));
    seen.length = 0;
    bookings.releaseHold(h.id);
    assert.deepEqual(seen, ['slots']);
    seen.length = 0;
    book(customer(), { date: DAY, startHour: 9 });
    assert.ok(seen.includes('booking') && seen.includes('slots'));
  } finally {
    bookings.events.off('change', listen);
  }
  // live.js sends "slots" (no personal data) to every customer screen, and private events only to their owner.
  const live = require('../server/live');
  const writes = [];
  const fake = (role, id) => ({ role, id, res: { write: (d) => writes.push([id || role, d]) } });
  const reqs = [];
  for (const [role, id] of [['customer', 'c1'], ['customer', 'c2'], ['desk', null], ['mechanic', 'm1']]) {
    const req = new (require('node:events').EventEmitter)();
    reqs.push(req);
    const res = { writeHead() {}, write: fake(role, id).res.write, on() {}, end() {} };
    live.subscribe(req, res, { role, id });
  }
  writes.length = 0;
  live.publish({ type: 'slots' });
  assert.deepEqual(writes.map((w) => w[0]).sort(), ['c1', 'c2', 'desk']);
  writes.length = 0;
  live.publish({ type: 'booking', customerId: 'c1', mechanicIds: ['m1'] });
  assert.deepEqual(writes.map((w) => w[0]).sort(), ['c1', 'desk', 'm1']);
  for (const req of reqs) req.emit('close');
});

/* ---------- minimum notice ---------- */

test('Minimum notice is a desk setting (default 90 minutes) applied to every way of picking a time', () => {
  fresh();
  assert.equal(bookings.rules.SETTING_DEFAULTS.minNoticeMinutes, 90);
  assert.equal(bookings.getSettings().minNoticeMinutes, 90);
  // 11 am: 1 pm is 120 minutes away, fine with 90.
  assert.equal(bookings.findSlot({ city, area }).startHour, 13);

  // The desk asks for 5 hours' notice: nothing before 5 pm today (4 pm + 1 h).
  const r = bookings.setSettings({ minNoticeMinutes: 300 }, 'desk@carfix.demo');
  assert.equal(r.settings.minNoticeMinutes, 300);
  assert.equal(r.settings.updatedBy, 'desk@carfix.demo');
  assert.equal(bookings.getSettings().minNoticeMinutes, 300, 'stored');
  assert.equal(bookings.findSlot({ city, area }).startHour, 17);
  const today = bookings.freeWindows({ city, area, days: 1 })[0].windows;
  assert.deepEqual(today.filter((w) => w.free).map((w) => w.startHour), [17]);
  assert.deepEqual(bookings.nextFreeSlots({ city, area, count: 1 }).map((s) => s.startHour), [17]);
  assert.equal(bookings.holdSlot({ slot: { date: '2026-12-01', startHour: 15 }, city, area, holder: 'n1' }).error, 'slot_taken');
  assert.equal(book(customer(), { date: '2026-12-01', startHour: 15 }).error, 'slot_taken');
  const b = book(customer(), { date: DAY, startHour: 9 }).booking;
  assert.match(bookings.reschedule(b.id, { date: '2026-12-01', startHour: 13 }, 'desk').error, /taken/);

  // 30 minutes: 1 pm is fine again; the change applies at once.
  bookings.setSettings({ minNoticeMinutes: 30 });
  assert.equal(bookings.findSlot({ city, area }).startHour, 13);
  assert.ok(bookings.reschedule(b.id, { date: '2026-12-01', startHour: 13 }, 'desk').booking);

  // Bad values are refused and change nothing.
  for (const bad of [-1, 1441, 'soon', 12.5]) assert.equal(bookings.setSettings({ minNoticeMinutes: bad }).status, 400);
  assert.equal(bookings.getSettings().minNoticeMinutes, 30);
  bookings.setSettings({ minNoticeMinutes: 90 });
});

test('The settings row is written to Supabase like every other table, and an unmigrated Supabase still loads', async () => {
  const sync = require('../server/sync');
  assert.ok(sync.TABLES.settings && sync.TABLES.settings.optional);
  const remote = sync.toRemote('settings', { key: 'desk', data: '{"minNoticeMinutes":45}', updated_at: 0 });
  assert.deepEqual(remote, { key: 'desk', data: { minNoticeMinutes: 45 }, updated_at: '1970-01-01T00:00:00.000Z' });

  const db = require('../server/db').open(':memory:');
  const warnings = [];
  const client = {
    async selectAll(table) {
      if (table === 'settings') throw new Error('relation "settings" does not exist');
      return [];
    },
  };
  const s = sync.createSync({ client, log: { warn: (m) => warnings.push(m), log() {}, error() {} } });
  assert.equal(await s.load(db), 0);
  assert.match(warnings.join(' '), /settings/);
});

/* ---------- customer not here ---------- */

test('Customer not here: the visit is missed, no fee, the customer is told to pick a new time and can rebook', () => {
  fresh();
  const who = customer();
  const b = book(who, { date: DAY, startHour: 11 }).booking;
  assert.match(bookings.customerNotHere(b.id, b.mechanicId).error, /arrived first/);
  assert.equal(bookings.customerNotHere(b.id, 'not-me').status, 404);
  bookings.mechanicStatus(b.id, b.mechanicId, 'arrived');
  assert.equal(bookings.mechanicView(bookings.getBooking(b.id)).canMarkNotHere, true);

  const seen = [];
  const listen = (e) => seen.push(e);
  bookings.events.on('change', listen);
  const missed = bookings.customerNotHere(b.id, b.mechanicId, 'Gate locked, phone off').booking;
  bookings.events.off('change', listen);
  assert.equal(missed.status, 'missed');
  assert.equal(missed.missed.feeCharged, false);
  assert.equal(missed.missed.fee, 0);
  assert.equal(bookings.rules.CHARGE_VISIT_FEE_WHEN_MISSED, false);
  assert.ok(seen.some((e) => e.type === 'booking' && e.id === b.id), 'the desk is told');

  const desk = bookings.deskView(missed);
  assert.ok(desk.flags.includes('customer_not_here'));
  assert.equal(desk.missed.note, 'Gate locked, phone off');

  const view = bookings.customerView(missed);
  assert.equal(view.notice.key, 'missed');
  assert.match(view.notice.text, /couldn't find you/);
  assert.match(view.notice.text, /No visit fee/);
  assert.equal(view.notice.action.kind, 'rebook');
  assert.equal(view.canChangeTime, true);
  // In the booking's language.
  const ta = bookings.customerView({ ...missed, lang: 'ta' });
  assert.equal(ta.notice.text, `${messages.text('ta', 'missed')} ${messages.text('ta', 'missedNoFee')}`);

  // The mechanic's day frees up: the job no longer counts as open.
  assert.ok(!bookings.mechanicList(city).find((m) => m.id === b.mechanicId).openJobs);

  // Rebooking from the app: a new time, booked again, message gone.
  const again = bookings.reschedule(b.id, { date: '2026-12-06', startHour: 9 }, 'customer', who.customer.id).booking;
  assert.equal(again.status, 'booked');
  assert.equal(again.notice, null);
  assert.deepEqual(again.slot, { date: '2026-12-06', startHour: 9 });
});

/* ---------- final price far above the range ---------- */

test('A final price more than 25% above the range needs a reason; the customer sees it and can ask the desk to call', () => {
  fresh();
  const who = customer();
  const b = book(who, { date: DAY, startHour: 13 }).booking;
  bookings.mechanicStatus(b.id, b.mechanicId, 'arrived');
  const limit = bookings.mechanicView(bookings.getBooking(b.id)).priceReasonAbove;
  assert.equal(limit, Math.round((b.estimate.high + b.estimate.visitFee) * 1.25));

  // Up to the limit: no reason needed.
  const fine = bookings.sendFinalQuote(b.id, b.mechanicId, [{ label: 'Brake pads', amount: limit }]).booking;
  assert.equal(fine.finalQuote.overRange, null);
  assert.equal(bookings.customerView(fine).canTalkToDesk, false);

  // Above it, no reason: refused with a code the screen can use.
  const refused = bookings.sendFinalQuote(b.id, b.mechanicId, [{ label: 'Brake pads and discs', amount: limit + 1 }]);
  assert.equal(refused.status, 400);
  assert.equal(refused.code, 'reason_needed');
  assert.equal(refused.limit, limit);

  const reason = 'Both discs are worn below the safe limit and must be replaced';
  const sent = bookings.sendFinalQuote(b.id, b.mechanicId, [{ label: 'Brake pads and discs', amount: limit * 2 }], reason).booking;
  assert.equal(sent.finalQuote.overRange.reason, reason);
  assert.ok(sent.finalQuote.overRange.pct > 25);

  const view = bookings.customerView(sent);
  assert.equal(view.overRange.reason, reason);
  assert.equal(view.canTalkToDesk, true);
  assert.equal(view.notice.key, 'priceAbove');
  assert.ok(view.notice.text.includes(reason));
  assert.equal(view.notice.action.kind, 'talk');
  assert.ok(bookings.deskView(sent).flags.includes('price_above_range'));

  // "Talk to the desk": the desk sees the request until someone calls back.
  assert.equal(bookings.requestDesk(b.id, 'someone-else').status, 404);
  const asked = bookings.requestDesk(b.id, who.customer.id).booking;
  assert.equal(asked.deskRequest.state, 'open');
  assert.ok(bookings.deskView(asked).flags.includes('customer_wants_desk'));
  assert.equal(bookings.customerView(asked).canTalkToDesk, false);
  assert.equal(bookings.customerView(asked).notice.key, 'deskWillCall');
  const doneReq = bookings.resolveDeskRequest(b.id, 'desk@carfix.demo').booking;
  assert.equal(doneReq.deskRequest.state, 'done');
  assert.ok(!bookings.deskView(doneReq).flags.includes('customer_wants_desk'));
});

/* ---------- each car's history ---------- */

test("Each car keeps its own history from the last 12 months; another car starts fresh", () => {
  fresh();
  const who = customer();
  const past = (dateIso, slot, car, codes = ['BRK-SVC']) => {
    bookings.setClock(() => new Date(dateIso));
    const r = bookings.createBooking({ source: 'app', customer: { id: who.customer.id }, lang: 'en', problem: 'x', codes, car: { name: car, segment: 'suv' }, city, area, slot });
    bookings.setClock(() => MORNING);
    assert.ok(r.booking, JSON.stringify(r));
    return r.booking;
  };
  const oct = past('2026-10-01T03:30:00Z', { date: '2026-10-03', startHour: 11 }, 'Hyundai Creta');
  past('2025-09-01T03:30:00Z', { date: '2025-09-03', startHour: 11 }, 'Hyundai Creta'); // 15 months ago: too old
  past('2026-11-01T03:30:00Z', { date: '2026-11-03', startHour: 11 }, 'Maruti Swift'); // another car
  const cancelled = past('2026-11-10T03:30:00Z', { date: '2026-11-12', startHour: 11 }, 'Hyundai Creta');
  bookings.cancel(cancelled.id, 'desk');
  const now = book(who, { date: DAY, startHour: 9 }).booking; // the Creta again

  const history = bookings.carHistory({ customerId: who.customer.id, carName: 'hyundai  creta', exceptBookingId: now.id });
  assert.equal(history.length, 1);
  assert.equal(history[0].bookingId, oct.id);
  assert.equal(history[0].date, '2026-10-03');
  assert.match(history[0].text, /, 3 Oct$/);
  assert.deepEqual(bookings.carHistory({ customerId: who.customer.id, carName: 'Hyundai Creta', sinceMonths: 24, exceptBookingId: now.id }).length, 2);

  // Shown on the desk's card and the mechanic's job card; not on a different car.
  assert.equal(bookings.deskView(bookings.getBooking(now.id)).carHistory[0].bookingId, oct.id);
  assert.equal(bookings.mechanicView(bookings.getBooking(now.id)).carHistory[0].text, history[0].text);
  assert.deepEqual(bookings.carHistory({ customerId: who.customer.id, carName: 'Tata Nexon' }), []);
  assert.deepEqual(bookings.carHistory({ customerId: who.customer.id, carName: 'Not given' }), []);
  assert.deepEqual(bookings.carHistory({ customerId: null, carName: 'Hyundai Creta' }), []);
  // An upcoming visit is not history.
  assert.ok(!bookings.carHistory({ customerId: who.customer.id, carName: 'Hyundai Creta' }).some((h) => h.bookingId === now.id));
});

/* ---------- messages ---------- */

test('Every customer message exists in all five languages and fills its values', () => {
  const keys = Object.keys(messages.MESSAGES.en);
  for (const lang of ['hi', 'kn', 'ta', 'te']) {
    assert.deepEqual(Object.keys(messages.MESSAGES[lang]).sort(), [...keys].sort(), lang);
    for (const key of keys) {
      const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort();
      assert.deepEqual(placeholders(messages.MESSAGES[lang][key]), placeholders(messages.MESSAGES.en[key]), `${lang}.${key}`);
    }
  }
  assert.equal(messages.text('xx', 'talkToDesk'), 'Talk to the desk');
  assert.equal(messages.text('hi', 'missedFee', { fee: 299 }), '₹299 की विज़िट फ़ीस देनी होगी।');
});

test('The minimum notice survives a restart: written to Supabase, read back on start', async () => {
  const { createFakeSupabase } = require('./fake-supabase');
  const { createClient } = require('../server/supabase');
  const sync = require('../server/sync');
  const fake = createFakeSupabase();
  await fake.listen();
  try {
    const client = createClient({ url: fake.url, secretKey: fake.SECRET, publishableKey: fake.PUBLISHABLE, timeoutMs: 2000 });
    const quiet = { log() {}, warn() {}, error() {} };
    const first = sync.createSync({ client, log: quiet });
    bookings.useDatabase(':memory:');
    sync.use(first);
    bookings.setSettings({ minNoticeMinutes: 45 }, 'desk@carfix.demo');
    assert.equal((await first.flush(2000)).ok, true);
    assert.equal(fake.tables.settings[0].key, 'desk');
    assert.equal(fake.tables.settings[0].data.minNoticeMinutes, 45);

    // "Restart": an empty working copy, loaded from Supabase.
    bookings.useDatabase(':memory:');
    assert.equal(bookings.getSettings().minNoticeMinutes, 90, 'defaults before the load');
    await sync.createSync({ client, log: quiet }).load(bookings.connection());
    assert.equal(bookings.getSettings().minNoticeMinutes, 45);
  } finally {
    sync.use(null);
    await fake.close();
    bookings.useDatabase(':memory:');
  }
});
