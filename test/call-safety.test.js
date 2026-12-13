'use strict';

// Two safety rules for V1's call (server/call.js):
//  - danger, a complaint or a request for a person is heard even after the
//    turn limit, and the caller's words are always kept;
//  - silence never hands a call to a person: three silences end it with a goodbye.
const test = require('node:test');
const assert = require('node:assert/strict');
const { call, bookings, play, customer } = require('./helpers');
const config = require('../server/config');
const brain = require('../server/brain');
const { say } = require('../server/phrases');

const CAP = config.maxTurns;

/** A call that has already used every turn it is allowed. */
function callAtCap(lang = 'en') {
  const start = call.startCall({ lang });
  call.getCall(start.callId).turns = CAP;
  return start.callId;
}
const callerWords = (r) => r.agent.transcript.filter((t) => t.who === 'caller').map((t) => t.text);

test('Past the turn limit, a fire still goes to a person as an emergency, and the words are kept', async () => {
  const id = callAtCap();
  const r = await call.handleTurn(id, 'my car is on fire');
  assert.equal(r.agent.status, 'handoff');
  assert.equal(r.agent.handoffReason, 'emergency');
  assert.deepEqual(callerWords(r), ['my car is on fire']);
  assert.match(r.agent.handoffNote, /my car is on fire/);
  assert.equal(r.say, say('en', 'handoffEmergency', { brand: config.brand }));
});

test('Past the turn limit, danger in any language is still an emergency', async () => {
  for (const [lang, line] of [['hi', 'गाड़ी में आग लग गई है'], ['ta', 'கார்ல ஃபயர் ஆயிடுச்சு'], ['kn', 'ಕಾರಿಗೆ ಬೆಂಕಿ ಹತ್ತಿದೆ'], ['te', 'కారు నుండి పొగ వస్తోంది'], ['en', 'smoke is coming from the bonnet']]) {
    const r = await call.handleTurn(callAtCap(lang), line);
    assert.equal(r.agent.handoffReason, 'emergency', line);
    assert.deepEqual(callerWords(r), [line]);
  }
});

test('Past the turn limit, a complaint and a request for a person keep their own handoffs', async () => {
  assert.equal((await call.handleTurn(callAtCap(), 'your mechanic never showed up yesterday')).agent.handoffReason, 'complaint');
  assert.equal((await call.handleTurn(callAtCap(), 'let me talk to a real person')).agent.handoffReason, 'caller_asked');
});

test('Past the turn limit, anything else ends the call as before, with the words kept', async () => {
  const r = await call.handleTurn(callAtCap(), 'need a car wash');
  assert.equal(r.agent.handoffReason, 'turn_limit');
  assert.equal(r.agent.turns, CAP + 1);
  assert.deepEqual(callerWords(r), ['need a car wash']);
  // Silence never counts toward the limit, so it never sends the call to a person (gap 3).
  const silent = await call.handleTurn(callAtCap(), '');
  assert.equal(silent.agent.handoffReason, null);
  assert.equal(silent.agent.turns, CAP);
  // Within the limit nothing changes: the last allowed turn is an ordinary turn.
  const start = call.startCall({ lang: 'en' });
  call.getCall(start.callId).turns = CAP - 1;
  const last = await call.handleTurn(start.callId, 'need a car wash');
  assert.equal(last.agent.status, 'in_progress');
  assert.equal(last.agent.step, 'car');
});

test('Past the turn limit the model is not asked, even when it is switched on', async () => {
  const requests = [];
  brain.setClient({ beta: { messages: { create: async (params) => { requests.push(params); throw new Error('must not be called'); } } } });
  const saved = { enabled: config.claudeEnabled, key: config.anthropicKey };
  config.claudeEnabled = true;
  config.anthropicKey = 'test-key';
  try {
    for (const [line, reason] of [['my car is on fire', 'emergency'], ['need a car wash', 'turn_limit']]) {
      const id = callAtCap();
      assert.equal(call.getCall(id).useClaude, true, 'this call would ask Claude on an ordinary turn');
      const r = await call.handleTurn(id, line);
      assert.equal(r.agent.handoffReason, reason, line);
      assert.equal(r.agent.brain, 'claude');
    }
    assert.equal(requests.length, 0);
  } finally {
    config.claudeEnabled = saved.enabled;
    config.anthropicKey = saved.key;
    brain.setClient(null);
  }
});

test('Three silences: a short goodbye in the caller\'s language, and the call ends without a handoff', async () => {
  for (const lang of ['en', 'hi', 'kn', 'ta', 'te']) {
    const start = call.startCall({ lang });
    const first = await call.handleTurn(start.callId, '');
    assert.equal(first.say, say(lang, 'noInput'), `${lang}: the first silence asks again`);
    await call.handleTurn(start.callId, '');
    const r = await call.handleTurn(start.callId, '');
    assert.equal(r.agent.status, 'abandoned', lang);
    assert.equal(r.agent.handoffReason, null, lang);
    assert.equal(r.ended, true, lang);
    assert.equal(r.say, say(lang, 'noInputBye'), lang);
    assert.equal(r.agent.transcript.at(-1).text, r.say, `${lang}: the goodbye is in the transcript`);
  }
  assert.equal(say('en', 'noInputBye'), 'I cannot hear you. Please call again when you are ready. Goodbye.');
});

test('Silence then speech carries on: only three silences in a row end the call', async () => {
  const r = await play('en', ['', '', 'my AC is not cooling', '']);
  assert.equal(r.agent.status, 'in_progress');
  assert.equal(r.agent.step, 'car');
});

test('A silent reminder call changes nothing: the visit stays booked and no person is needed', async () => {
  const me = customer();
  const booked = await play('en', ['need a general service', 'Swift', 'Koramangala', 'yes'], { customer: me });
  const booking = bookings.getBooking(booked.agent.booking.id);
  const reminder = call.startReminderCall({ booking, customer: me });
  let r;
  for (const line of ['', '', '']) r = await call.handleTurn(reminder.callId, line);
  assert.equal(r.agent.status, 'done');
  assert.equal(r.agent.outcome, 'none');
  assert.equal(r.agent.handoffReason, null);
  assert.equal(bookings.getBooking(booking.id).status, 'booked');
  assert.match(r.say, /your visit stays today, \d+ to \d+ [ap]m\. Thank you\./, 'the visit time is said, not left blank');
});
