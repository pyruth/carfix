'use strict';

// V2: changing a booking on calls in (drill 10) and out (drill 11), and the silence ladder (drill 12).
process.env.ANTHROPIC_API_KEY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTextCall } = require('../server/voice/text-call');
const { createAppMock } = require('../server/voice/app-mock');

// Noon in Bengaluru on 12 Dec 2026. Priya's Swift visit is tomorrow, 11 am to 1 pm.
const NOW = Date.parse('2026-12-12T06:30:00Z');
const clock = { now: () => NOW, setTimeout, clearTimeout };

function setup() {
  return createAppMock({ clock, seed: 'demo' });
}
const visitActions = (mock) => mock.calls.filter((c) => c.cmd === 'visitAction' && !c.replay);
const priyaVisit = (mock) => mock.listVisits('cust-priya')[0];

/* ---------- drill 10: inbound ---------- */

test('drill 10a: inbound reschedule: the visit, two slots, a pick, a readback, a second yes, then the result', async () => {
  const mock = setup();
  const before = priyaVisit(mock);
  const call = createTextCall({ phone: '+919800000001', clock, mock });
  await call.start();
  await call.say('I want to reschedule my visit');
  assert.equal(
    call.lastText(),
    'I see a visit for your Swift tomorrow, between 11 and 1. I can move it to today, between 3 and 5, or today, between 5 and 7. Which one suits you?',
  );
  await call.say('the second one');
  assert.equal(call.lastText(), "So I'll move your Swift visit to today, between 5 and 7. Shall I go ahead?");
  assert.equal(visitActions(mock).length, 0, 'nothing moved before the second yes');
  await call.say('yes');
  const [action] = visitActions(mock);
  assert.equal(action.arg.action, 'reschedule');
  assert.equal(action.arg.expectedVisitVersion, before.visitVersion);
  assert.equal(action.arg.consent.promptId, 'confirm_reschedule');
  assert.equal(call.lastText(), 'Done. Your visit is now today, between 5 and 7. Is there anything else I can help you with?');
  const after = priyaVisit(mock);
  assert.equal(after.window.start, '2026-12-12T11:30:00.000Z');
  assert.equal(after.visitVersion, before.visitVersion + 1);
  assert.deepEqual(mock.listInbox('cust-priya').map((m) => m.type), ['visit_moved']);
  await call.say('no');
  assert.equal(call.ended().reason, 'completed');
});

test('drill 10b: picking a slot by its hour ("the 5 o\'clock one")', async () => {
  const mock = setup();
  const call = createTextCall({ phone: '+919800000001', clock, mock });
  await call.start();
  await call.say('can I change my visit to another day');
  await call.say("the 5 o'clock one please");
  assert.equal(call.lastText(), "So I'll move your Swift visit to today, between 5 and 7. Shall I go ahead?");
  assert.equal(call.lastSay().promptId, 'confirm_reschedule');
  await call.say('no, leave it');
  assert.equal(call.lastText(), "Okay, I haven't changed anything. Is there anything else I can help you with?");
  assert.equal(visitActions(mock).length, 0);
});

test('drill 10c: inbound cancel: what will be cancelled, no charge, a second yes, then cancelled', async () => {
  const mock = setup();
  const call = createTextCall({ phone: '+919800000001', clock, mock });
  await call.start();
  await call.say('I need to cancel my booking');
  assert.equal(
    call.lastText(),
    "I see a visit for your Swift tomorrow, between 11 and 1. I'll cancel your Swift visit tomorrow, between 11 and 1. There's no charge for cancelling. Shall I cancel it?",
  );
  assert.equal(visitActions(mock).length, 0);
  await call.say('yes, cancel it');
  assert.equal(visitActions(mock)[0].arg.action, 'cancel');
  assert.equal(call.lastText(), 'Done. Your visit is cancelled. Is there anything else I can help you with?');
  assert.equal(priyaVisit(mock).state, 'cancelled');
});

test('drill 10d: a late cancel states the amount the app says is kept', async () => {
  const mock = setup();
  const meena = mock.getCustomer('cust-meena');
  mock.addVisit({ customerId: meena.customerId, carName: 'Hyundai i20', start: { dayOffset: 0, hour: 14 } }); // in two hours
  const call = createTextCall({ phone: meena.phone, clock, mock });
  await call.start();
  await call.say('please cancel my visit');
  assert.equal(
    call.lastText(),
    "I see a visit for your i20 today, between 2 and 4. I'll cancel your i20 visit today, between 2 and 4. It's less than 3 hours before the visit, so the 200 rupee visit fee won't be refunded. Shall I cancel it?",
  );
  await call.say('no');
  assert.equal(visitActions(mock).length, 0);
});

test('drill 10e: no upcoming visit → say so and hand to a person (not_found)', async () => {
  const mock = setup();
  const call = createTextCall({ phone: '+919800000003', clock, mock });
  await call.start();
  await call.say('I want to reschedule my visit');
  assert.equal(call.lastText(), "I can't find an upcoming visit on this number. I'll connect you to a person on our team. Please stay on the line.");
  assert.equal(call.ofType('handoff')[0].ticket.kind, 'not_found');
});

test('drill 10f: several visits → a person', async () => {
  const mock = setup();
  const call = createTextCall({ phone: '+919800000002', clock, mock });
  await call.start();
  await call.say('I want to cancel my booking');
  assert.match(call.lastText(), /^I see more than one visit on this number\. I'll connect you to a person/);
  assert.equal(call.ofType('handoff')[0].ticket.kind, 'unsure');
  assert.equal(visitActions(mock).length, 0);
});

test('drill 10g: not_allowed from the app → can\'t change it now, offer a person', async () => {
  const mock = setup();
  const call = createTextCall({ phone: '+919800000001', clock, mock });
  await call.start();
  await call.say('I want to cancel my visit');
  mock.failNext('visitAction', { error: 'not_allowed', allowedActions: ['confirm'] });
  await call.say('yes');
  assert.equal(call.lastText(), "Sorry, I can't change this visit on the call now. Shall I connect you to a person on our team?");
  assert.equal(priyaVisit(mock).state, 'booked');
  await call.say('yes');
  assert.equal(call.ofType('handoff')[0].ticket.kind, 'wants_human');
});

test('drill 10h: a visit the app no longer allows changing is refused up front', async () => {
  const mock = setup();
  const call = createTextCall({ phone: '+919800000004', clock, mock });
  await call.start();
  await call.say('I want to reschedule my visit');
  assert.equal(
    call.lastText(),
    "I see a visit for your Honda City tomorrow, between 1 and 3. Sorry, I can't change this visit on the call now. Shall I connect you to a person on our team?",
  );
  assert.equal(mock.calls.filter((c) => c.cmd === 'visitSlots').length, 0);
});

test('drill 10i: a stale visit version → fetch again, state it again, ask again', async () => {
  const mock = setup();
  const call = createTextCall({ phone: '+919800000001', clock, mock });
  await call.start();
  await call.say('I want to reschedule my visit');
  await call.say('the first one');
  mock.failNext('visitAction', { error: 'stale_version', current: { visitVersion: 2 } });
  await call.say('yes');
  assert.equal(call.lastText(), 'I see a visit for your Swift tomorrow, between 11 and 1. Do you want to move it or cancel it?');
  assert.equal(mock.calls.filter((c) => c.cmd === 'getVisit').length, 2);
  assert.equal(priyaVisit(mock).window.start, '2026-12-13T05:30:00.000Z', 'not moved');
  await call.say('move it');
  await call.say('the first one');
  await call.say('yes');
  assert.match(call.lastText(), /^Done\. Your visit is now today, between 3 and 5\./);
});

test('drill 10j: the app unavailable while changing a visit → can\'t confirm, nothing changed', async () => {
  const mock = setup();
  const call = createTextCall({ phone: '+919800000001', clock, mock });
  await call.start();
  await call.say('I need to cancel my booking');
  mock.setUnavailable(['visitAction']);
  await call.say('yes');
  assert.equal(call.lastText(), "Sorry, I can't confirm that right now. Shall I connect you to a person on our team?");
  assert.equal(priyaVisit(mock).state, 'booked');
});

test('a visit booked from the link can then be moved on a call', async () => {
  const mock = setup();
  const meena = mock.getCustomer('cust-meena');
  const first = createTextCall({ phone: meena.phone, clock, mock });
  await first.start();
  await first.say('my Swift brakes squeak');
  await first.say('2019');
  await first.say('yes');
  await first.say('yes');
  const caseRef = first.ended().caseRef;
  const slot = mock.bookingSlots()[1];
  const booked = mock.bookFromLink({ caseRef, slotId: slot.slotId, address: '12 MG Road' });
  assert.equal(booked.ok, true);
  assert.equal(booked.visit.feePaidPaise, 20000);
  const second = createTextCall({ phone: meena.phone, clock, mock });
  await second.start();
  await second.say('I want to reschedule my visit');
  assert.match(second.lastText(), /^I see a visit for your Swift /);
});

/* ---------- drill 11: outbound ---------- */

test('drill 11a: outbound, right person → keep', async () => {
  const mock = setup();
  const visitId = priyaVisit(mock).visitId;
  const call = createTextCall({ outbound: visitId, clock, mock });
  await call.start();
  assert.equal(call.lastText(), "Hello, this is CarFix calling about a car service visit. I'm an automated assistant. Am I speaking with Priya?");
  await call.say('yes, speaking');
  assert.equal(call.lastText(), 'I see a visit for your Swift tomorrow, between 11 and 1. Would you like to keep it, move it, or cancel it?');
  await call.say('keep it');
  assert.equal(visitActions(mock)[0].arg.action, 'confirm');
  assert.equal(priyaVisit(mock).confirmed, true);
  assert.equal(call.lastText(), 'Thank you. Your visit stays as booked. Thank you for calling CarFix. Goodbye.');
  assert.equal(call.ended().reason, 'completed');
});

test('drill 11b: outbound, right person → move', async () => {
  const mock = setup();
  const visitId = priyaVisit(mock).visitId;
  const call = createTextCall({ outbound: visitId, clock, mock });
  await call.start();
  await call.say('haan, main hi bol rahi hoon');
  await call.say('I want to move it');
  assert.equal(call.lastSay().promptId, 'offer_slots');
  await call.say('the first one');
  await call.say('yes');
  assert.equal(visitActions(mock)[0].arg.action, 'reschedule');
  assert.match(call.lastText(), /^Done\. Your visit is now today, between 3 and 5\./);
});

test('drill 11c: outbound, right person → cancel', async () => {
  const mock = setup();
  const visitId = priyaVisit(mock).visitId;
  const call = createTextCall({ outbound: visitId, clock, mock });
  await call.start();
  await call.say('yes');
  await call.say('cancel it');
  assert.equal(call.lastSay().promptId, 'confirm_cancel+cancel_free+ask_cancel');
  await call.say('yes');
  assert.equal(priyaVisit(mock).state, 'cancelled');
});

test('drill 11d: outbound, wrong person → apologise and end; nothing disclosed; the visit stays booked', async () => {
  const mock = setup();
  const visitId = priyaVisit(mock).visitId;
  const call = createTextCall({ outbound: visitId, clock, mock });
  await call.start();
  await call.say('no, wrong number');
  assert.equal(call.lastText(), 'Sorry to bother you. Goodbye.');
  assert.equal(call.ended().reason, 'wrong_person');
  const all = call.texts().join(' ');
  assert.doesNotMatch(all, /Swift|between|tomorrow|11/);
  assert.equal(priyaVisit(mock).state, 'booked');
  assert.equal(visitActions(mock).length, 0);
});

test('drill 11e: outbound, unsure who answered → apologise and end', async () => {
  const mock = setup();
  const visitId = priyaVisit(mock).visitId;
  const call = createTextCall({ outbound: visitId, clock, mock });
  await call.start();
  await call.say('she is not here right now');
  assert.equal(call.ended().reason, 'wrong_person');
  assert.equal(priyaVisit(mock).state, 'booked');
});

test('drill 11f: outbound, silence → the ladder ends the call; the visit stays booked', async () => {
  const mock = setup();
  const visitId = priyaVisit(mock).visitId;
  const call = createTextCall({ outbound: visitId, clock, mock });
  await call.start();
  await call.conductor.onSilence(1);
  assert.equal(call.lastText(), 'Am I speaking with Priya?');
  await call.conductor.onSilence(2);
  await call.conductor.onSilence(3);
  assert.equal(call.ended().reason, 'silence');
  assert.equal(priyaVisit(mock).state, 'booked');
  assert.equal(visitActions(mock).length, 0);
  assert.equal(call.ofType('handoff').length, 0);
});

/* ---------- drill 12: the silence ladder ---------- */

test('drill 12: the silence ladder repeats, checks, then ends politely, and never hands off or cancels', async () => {
  const mock = setup();
  const call = createTextCall({ phone: '+919800000001', clock, mock });
  await call.start();
  await call.say('my brakes squeak');
  await call.conductor.onSilence(1);
  assert.equal(call.lastText(), 'Which car is it, and which year?');
  await call.conductor.onSilence(2);
  assert.equal(call.lastText(), 'Are you still there?');
  await call.conductor.onSilence(3);
  assert.equal(call.lastText(), "I can't hear you, so I'll end the call now. Please call us again anytime. Goodbye.");
  assert.equal(call.ended().reason, 'silence');
  assert.equal(call.ofType('handoff').length, 0);
  assert.equal(mock.listTickets().length, 0);
  assert.equal(visitActions(mock).length, 0);
});

test('drill 12b: silence in the middle of a cancellation cancels nothing', async () => {
  const mock = setup();
  const call = createTextCall({ phone: '+919800000001', clock, mock });
  await call.start();
  await call.say('cancel my visit please');
  await call.conductor.onSilence(1);
  assert.equal(call.lastText(), 'Shall I cancel it?');
  await call.conductor.onSilence(2);
  await call.conductor.onSilence(3);
  assert.equal(priyaVisit(mock).state, 'booked');
  assert.equal(call.ended().reason, 'silence');
});

test('drill 12c: speaking resets nothing dangerous: a final after level 1 carries on normally', async () => {
  const mock = setup();
  const call = createTextCall({ phone: '+919800000001', clock, mock });
  await call.start();
  await call.conductor.onSilence(1);
  assert.equal(call.lastText(), "What's the problem with your car?");
  await call.say('the AC is not cooling');
  assert.equal(call.lastText(), 'Which car is it, and which year?');
  assert.equal(call.ended(), null);
});

/* ---------- review fix 1: a new booking is not a change to an existing visit ---------- */

const upcomingCalls = (mock) => mock.calls.filter((c) => c.cmd === 'upcomingVisits');

test('fix 1a: an anonymous "ok I need an appointment for AC service" is a new booking, not a missing visit', async () => {
  const mock = setup();
  const call = createTextCall({ clock, mock }); // no number, no customer
  await call.start();
  await call.say('ok I need an appointment for AC service');
  assert.equal(call.lastText(), 'Which car is it, and which year?');
  assert.equal(upcomingCalls(mock).length, 0);
  assert.equal(call.ofType('handoff').length, 0);
  assert.deepEqual(call.inspect().facts.symptoms.map((s) => s.jobCode), ['AC-SVC']);
});

test('fix 1b: "Yes, I want a booking for my brakes" from a customer with a visit keeps the brakes and confirms nothing', async () => {
  const mock = setup();
  const call = createTextCall({ phone: '+919800000001', clock, mock });
  await call.start();
  await call.say('Yes, I want a booking for my brakes');
  assert.equal(call.lastText(), 'Which car is it, and which year?');
  assert.deepEqual(call.inspect().facts.symptoms.map((s) => s.jobCode), ['BRK-SVC']);
  assert.equal(visitActions(mock).length, 0);
  assert.equal(priyaVisit(mock).confirmed, false);
  assert.equal(upcomingCalls(mock).length, 0);
});

test('fix 1c: a plain "ok, I want to book an appointment" (no job yet) asks for the problem', async () => {
  const mock = setup();
  const call = createTextCall({ phone: '+919800000001', clock, mock });
  await call.start();
  await call.say('ok, I want to book an appointment');
  assert.equal(call.lastSay().promptId, 'ask_problem_again');
  assert.equal(upcomingCalls(mock).length, 0);
  assert.equal(priyaVisit(mock).confirmed, false);
});

test('fix 1d: the genuine requests still reach the visit: reschedule, cancel, confirm', async () => {
  const cases = [
    ['I want to reschedule my visit', /^I see a visit for your Swift tomorrow, between 11 and 1\. I can move it to /],
    ['cancel my booking', /^I see a visit for your Swift tomorrow, between 11 and 1\. I'll cancel your Swift visit/],
    ['confirm my visit tomorrow', /^I see a visit for your Swift tomorrow, between 11 and 1\. Thank you\. Your visit stays as booked\./],
  ];
  for (const [said, reply] of cases) {
    const mock = setup();
    const call = createTextCall({ phone: '+919800000001', clock, mock });
    await call.start();
    await call.say(said);
    assert.match(call.lastText(), reply, said);
    assert.equal(upcomingCalls(mock).length, 1, said);
  }
  const mock = setup();
  const call = createTextCall({ phone: '+919800000001', clock, mock });
  await call.start();
  await call.say('confirm my visit tomorrow');
  assert.equal(visitActions(mock)[0].arg.action, 'confirm');
  assert.equal(priyaVisit(mock).confirmed, true);
});

/* ---------- review fix 2: repeating an offered time word for word ---------- */

const { matchSlot } = require('../server/voice/conductor');

/** A two-hour window `dayOffset` days from 12 Dec, starting at `hour` India time. */
const slotAt = (dayOffset, hour) => ({
  window: {
    start: new Date(Date.UTC(2026, 11, 12 + dayOffset, hour) - 5.5 * 3600e3).toISOString(),
    end: new Date(Date.UTC(2026, 11, 12 + dayOffset, hour + 2) - 5.5 * 3600e3).toISOString(),
  },
});

test('fix 2a: matchSlot reads a start and end pair, so touching windows are told apart', () => {
  const touching = [slotAt(1, 11), slotAt(1, 13)]; // 11 to 1, 1 to 3
  assert.equal(matchSlot('tomorrow between 11 and 1', touching, NOW), 0);
  assert.equal(matchSlot('between eleven and one', touching, NOW), 0);
  assert.equal(matchSlot('between 1 and 3', touching, NOW), 1);
  const evening = [slotAt(0, 15), slotAt(0, 17)]; // 3 to 5, 5 to 7
  assert.equal(matchSlot('between 3 and 5', evening, NOW), 0);
  assert.equal(matchSlot('5 to 7 please', evening, NOW), 1);
});

test('fix 2b: one hour prefers the slot that starts at it', () => {
  const touching = [slotAt(1, 11), slotAt(1, 13)];
  assert.equal(matchSlot('at 1', touching, NOW), 1);
  assert.equal(matchSlot('the 11 one', touching, NOW), 0);
  assert.equal(matchSlot('one o clock', touching, NOW), 1);
});

test('fix 2c: first / second / earlier / later, and morning / afternoon / evening, still work', () => {
  const touching = [slotAt(1, 11), slotAt(1, 13)];
  assert.equal(matchSlot('the first one', touching, NOW), 0);
  assert.equal(matchSlot('the second one', touching, NOW), 1);
  assert.equal(matchSlot('the earlier one', touching, NOW), 0);
  assert.equal(matchSlot('the later one', touching, NOW), 1);
  assert.equal(matchSlot('the morning one', touching, NOW), 0);
  assert.equal(matchSlot('in the afternoon', touching, NOW), 1);
  const evening = [slotAt(0, 15), slotAt(0, 17)];
  assert.equal(matchSlot('the later one', evening, NOW), 1);
  assert.equal(matchSlot('the evening one', evening, NOW), 1);
  assert.equal(matchSlot('tomorrow', touching, NOW), null, 'both are tomorrow');
  assert.equal(matchSlot('hmm', touching, NOW), null);
});

test('fix 2d: in a call, repeating the first offered time is understood (11 to 1, then 1 to 3)', async () => {
  // 7:30 am in Bengaluru on 13 Dec: the first windows on offer are 11 to 1 and 1 to 3 today.
  const early = Date.parse('2026-12-13T02:00:00Z');
  const earlyClock = { now: () => early, setTimeout, clearTimeout };
  const mock = createAppMock({ clock: earlyClock, seed: 'demo' });
  mock.addVisit({ customerId: 'cust-meena', carName: 'Hyundai i20', start: { dayOffset: 1, hour: 9 } });
  const call = createTextCall({ phone: '+919800000003', clock: earlyClock, mock });
  await call.start();
  await call.say('I want to reschedule my visit');
  assert.match(call.lastText(), /I can move it to today, between 11 and 1, or today, between 1 and 3\. Which one suits you\?$/);
  await call.say('today between 11 and 1');
  assert.equal(call.lastText(), "So I'll move your i20 visit to today, between 11 and 1. Shall I go ahead?");
});

test('fix 2e: in a call, "between 3 and 5" picks the 3 to 5 window, not a miss', async () => {
  const mock = setup();
  const call = createTextCall({ phone: '+919800000001', clock, mock });
  await call.start();
  await call.say('I want to reschedule my visit');
  assert.match(call.lastText(), /today, between 3 and 5, or today, between 5 and 7\./);
  await call.say('between 3 and 5');
  assert.equal(call.lastText(), "So I'll move your Swift visit to today, between 3 and 5. Shall I go ahead?");
  assert.equal(call.inspect().ticket, null);
});
