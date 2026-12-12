'use strict';

// V2 safety: the screener runs first, the words are saved before the turn cap,
// "no fire" gets one confirming question. Drills 4 and 5, plus the screener itself.
process.env.ANTHROPIC_API_KEY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTextCall } = require('../server/voice/text-call');
const { createAppMock } = require('../server/voice/app-mock');
const { screen, screenPartial } = require('../server/voice/screener');
const { DEFAULT_MAX_TURNS } = require('../server/voice/conductor');

const NOW = Date.parse('2026-12-12T06:30:00Z');
const clock = { now: () => NOW, setTimeout, clearTimeout };

function newCall(opts = {}) {
  const mock = createAppMock({ clock, seed: 'demo' });
  return createTextCall({ phone: '+919800000001', clock, mock, ...opts });
}

test('the turn cap defaults to 30', () => {
  assert.equal(DEFAULT_MAX_TURNS, 30);
});

test('drill 4: model off, a fire report on the turn after the cap → urgent emergency, words in the transcript', async () => {
  const call = newCall(); // no extractor: rules only
  await call.start();
  // Questions with approved answers never count as misses, so the call reaches the cap.
  for (let i = 0; i < DEFAULT_MAX_TURNS; i++) await call.say('are you a robot?');
  assert.equal(call.ofType('handoff').length, 0);
  assert.equal(call.inspect().turns, DEFAULT_MAX_TURNS);

  await call.say('my car is on fire on the highway');
  const [handoff] = call.ofType('handoff');
  assert.equal(handoff.ticket.kind, 'emergency');
  assert.equal(handoff.ticket.urgent, true);
  assert.equal(handoff.ticket.packet.triggerPhrase, 'my car is on fire on the highway');
  const said = call.inspect().transcript.filter((t) => t.who === 'caller').map((t) => t.text);
  assert.equal(said[said.length - 1], 'my car is on fire on the highway');
  assert.ok(call.events('call.turn.final').some((e) => e.data.text === 'my car is on fire on the highway'));
  assert.ok(call.events('call.urgency.confirmed').length === 1);
  assert.equal(call.lastText(), "If anyone is hurt, or there is fire or smoke, move away from the car and call 112 now. I'll connect you to a person on our team. Please stay on the line.");
  const [ticket] = call.mock.listTickets();
  assert.equal(ticket.urgent, true);
  assert.equal(ticket.kind, 'emergency');
});

test('drill 4b: an ordinary turn after the cap → unsure, with the words saved first', async () => {
  const call = newCall({ maxTurns: 3 });
  await call.start();
  for (let i = 0; i < 3; i++) await call.say('who is this?');
  await call.say('my brakes squeak');
  const [handoff] = call.ofType('handoff');
  assert.equal(handoff.ticket.kind, 'unsure');
  assert.equal(handoff.ticket.packet.reason, 'turn_cap');
  assert.ok(call.inspect().transcript.some((t) => t.who === 'caller' && t.text === 'my brakes squeak'));
});

test('drill 5: "there is no fire, just a noise" → exactly one confirming question; "no" carries on', async () => {
  const call = newCall();
  await call.start();
  await call.say('there is no fire, just a noise');
  assert.equal(call.lastText(), 'Just to be safe: is there any fire or smoke right now?');
  assert.equal(call.ofType('handoff').length, 0);
  await call.say('no');
  assert.equal(call.lastText(), 'Okay, good. Which car is it, and which year?');
  assert.deepEqual(call.inspect().facts.symptoms.map((s) => s.jobCode), ['ENG-DIAG']);
  // Only one question per call: a second "no smoke" carries straight on.
  await call.say('Swift 2019, and no fire at all');
  assert.equal(call.says().filter((s) => s.promptId === 'ask_fire_smoke').length, 1);
  assert.equal(call.lastText(), 'A 2019 Swift, and engine check. Is that right?');
  assert.equal(call.ofType('handoff').length, 0);
});

test('drill 5b: "yes" to the confirming question → emergency', async () => {
  const call = newCall();
  await call.start();
  await call.say('there is no fire, just a noise');
  await call.say('yes');
  const [handoff] = call.ofType('handoff');
  assert.equal(handoff.ticket.kind, 'emergency');
  assert.equal(handoff.ticket.urgent, true);
});

test('drill 5c: "no fire, but smoke from the bonnet" is not negated', async () => {
  const s = screen('no fire, but there is smoke coming from the bonnet');
  assert.equal(s.emergency, true);
  assert.equal(s.emergencyNegated, false);
});

test('screener: danger, negation, complaints and asking for a person, in several languages', () => {
  assert.deepEqual(
    ['there is no fire, just a noise', 'smoke is coming from the bonnet', 'என் கார்ல புகை வருது', 'கார்ல ஃபயர் ஆயிடுச்சு', 'my brakes failed'].map((t) => {
      const s = screen(t);
      return [s.emergency, s.emergencyNegated];
    }),
    [[true, true], [true, false], [true, false], [true, false], [true, false]],
  );
  assert.equal(screen('the engine misfires at signals').emergency, false);
  assert.equal(screen('white smoke from the exhaust').emergency, false);
  assert.equal(screen('Wash available-a? Also mechanic varala').complaint, true);
  assert.equal(screen('I want to talk to a person').wantsHuman, true);
  assert.equal(screen('can I speak to an agent').wantsHuman, true);
});

test('a partial only raises a suspicion, once per turn; the transfer waits for the final', async () => {
  const call = newCall();
  await call.start();
  call.conductor.onPartial({ text: 'there is smoke', turnSeq: 1 });
  call.conductor.onPartial({ text: 'there is smoke coming', turnSeq: 1 });
  call.conductor.onPartial({ text: 'there is no fire', turnSeq: 2 });
  assert.equal(call.events('call.urgency.suspected').length, 1);
  assert.equal(call.ofType('handoff').length, 0);
  assert.equal(screenPartial('accident aagala').suspected, false);
});

test('a complaint (a missed visit) goes to a person with an apology', async () => {
  const call = newCall();
  await call.start();
  await call.say('the mechanic never came yesterday');
  assert.equal(call.ofType('handoff')[0].ticket.kind, 'complaint');
  assert.equal(call.lastText(), "I'm sorry about that. I'll connect you to a person on our team. Please stay on the line.");
});

test('asking for a person goes to a person at once', async () => {
  const call = newCall();
  await call.start();
  await call.say('my brakes squeak');
  await call.say('can I talk to a real person please');
  const [handoff] = call.ofType('handoff');
  assert.equal(handoff.ticket.kind, 'wants_human');
  assert.equal(handoff.ticket.packet.lastQuestion, 'Which car is it, and which year?');
  assert.deepEqual(handoff.ticket.packet.symptoms.map((s) => s.jobCode), ['BRK-SVC']);
});

test('off-topic: one polite redirect with the pending question; the second time, a person', async () => {
  const call = newCall();
  await call.start();
  await call.say('who will win the cricket match today?');
  assert.equal(call.lastText(), "Sorry, I can only help with car repairs and bookings. What's the problem with your car?");
  await call.say('tell me a joke');
  assert.equal(call.ofType('handoff')[0].ticket.kind, 'off_topic');
});

test('two failed attempts at the same question → unsure', async () => {
  const call = newCall();
  await call.start();
  await call.say('hmm');
  assert.equal(call.lastSay().promptId, 'ask_problem_again');
  await call.say('umm well');
  assert.equal(call.ofType('handoff')[0].ticket.kind, 'unsure');
});

test('an emergency heard only by the model still transfers (the model can add a flag, never remove one)', async () => {
  const extractor = {
    model: 'fake',
    extract: async () => ({ language: 'en', ops: [], car: null, year: null, intents: ['emergency'], answer: null, followUp: null }),
  };
  const call = newCall({ extractor });
  await call.start();
  await call.say('the car is making a terrible grinding and I am stuck on the flyover');
  assert.equal(call.ofType('handoff')[0].ticket.kind, 'emergency');
});

test('an emergency clears speech still playing (with playback acks)', async () => {
  const call = newCall({ playbackAcks: true });
  await call.start(); // greeting not yet played
  await call.say('there has been an accident');
  const clear = call.ofType('clear')[0];
  assert.ok(clear);
  assert.equal(clear.genId, 1);
});
