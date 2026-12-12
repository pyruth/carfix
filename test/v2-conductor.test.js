'use strict';

// V2 conductor mechanics: one turn at a time, late model replies, genIds, language, events.
process.env.ANTHROPIC_API_KEY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTextCall } = require('../server/voice/text-call');
const { createAppMock } = require('../server/voice/app-mock');
const { createAppClient } = require('../server/voice/app-client');
const { createConductor, createConductorFactory } = require('../server/voice/conductor');

const NOW = Date.parse('2026-12-12T06:30:00Z');
const clock = { now: () => NOW, setTimeout, clearTimeout };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function newCall(opts = {}) {
  const mock = createAppMock({ clock, seed: 'demo' });
  return createTextCall({ phone: '+919800000001', clock, mock, ...opts });
}

const reply = (fields) => ({ language: 'en', ops: [], car: null, year: null, intents: [], answer: null, followUp: null, ...fields });

test('createConductor needs an app; the factory binds it for the session', () => {
  assert.throws(() => createConductor({ callId: 'x', emit() {} }), /app client/);
  const mock = createAppMock({ clock });
  const make = createConductorFactory({ app: createAppClient(mock), playbackAcks: true });
  const c = make({ callId: 'c1', session: { lang: 'kn', direction: 'inbound' }, clock, emit() {} });
  assert.equal(c.playbackAcks, true);
  assert.equal(c.lang, 'kn');
});

test('overlapping finals are handled one at a time, in order', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const extractor = {
    model: 'fake',
    extract: async ({ text }) => {
      if (text.startsWith('it feels')) await gate;
      return reply({ ops: [{ op: 'add', jobCode: 'SUSP-DIAG', rawPhrase: text, label: null, position: null, certainty: 'medium' }] });
    },
  };
  const call = newCall({ extractor, modelTimeoutMs: 1000 });
  await call.start();
  const first = call.say('it feels wobbly on the road');
  const second = call.say('Swift 2019');
  await sleep(20);
  assert.equal(call.inspect().transcript.filter((t) => t.who === 'caller').length, 1, 'the second final waits');
  release();
  await Promise.all([first, second]);
  const order = call.inspect().transcript.map((t) => `${t.who}:${t.text}`);
  assert.deepEqual(order.slice(1), [
    'caller:it feels wobbly on the road',
    'agent:Which car is it, and which year?',
    'caller:Swift 2019',
    'agent:A 2019 Swift, and suspension and steering check. Is that right?',
  ]);
});

test('a late model reply never overwrites what the call has moved on to', async () => {
  let lateResolved = false;
  const extractor = {
    model: 'fake',
    extract: async () => {
      await sleep(150);
      lateResolved = true;
      return reply({ ops: [{ op: 'add', jobCode: 'BRK-SVC', rawPhrase: 'late', label: null, position: null, certainty: 'high' }], car: 'Maruti Swift', year: 2015 });
    },
  };
  const call = newCall({ extractor, modelTimeoutMs: 30 });
  await call.start();
  await call.say('it does something odd');
  assert.equal(call.lastSay().promptId, 'ask_problem_again', 'past the deadline the rules answered');
  await call.say('the AC is not cooling');
  await sleep(200);
  assert.ok(lateResolved);
  const facts = call.inspect().facts;
  assert.deepEqual(facts.symptoms.map((s) => s.jobCode), ['AC-SVC']);
  assert.equal(facts.car, null);
  assert.equal(facts.year, null);
});

test('after three model failures in a row the call carries on with rules only, and says so', async () => {
  let asked = 0;
  const extractor = { model: 'fake', extract: async () => { asked += 1; return null; } };
  const call = newCall({ extractor, maxTurns: 50 });
  await call.start();
  await call.say('are you a robot?'); // the rules have this answer: the model is not asked
  assert.equal(asked, 0);
  await call.say('it does something odd');
  assert.equal(call.ofType('lane').length, 1);
  await call.say('my Swift brakes squeak'); // covered by the rules: no model call, the failure count stands
  await call.say('the year? it is hard to say');
  await call.say('hmm, not sure, sort of old');
  assert.equal(asked, 3);
  assert.deepEqual(call.ofType('lane').map((l) => l.reason), ['rules_and_model', 'model_off']);
  assert.equal(call.events('call.lane.changed').length, 1);
  assert.equal(call.inspect().modelOff, true);
});

test('genId goes up by one with every say, and clauses count from 0', async () => {
  const call = newCall();
  await call.start();
  await call.say('my Swift brakes squeak');
  await call.say('2019');
  await call.say('yes');
  const says = call.says();
  says.forEach((s, i) => {
    assert.equal(s.genId, i + 1);
    assert.deepEqual(s.clauses.map((c) => c.clauseId), s.clauses.map((_, j) => j));
    assert.ok(['template', 'model'].includes(s.lane));
  });
});

test('states: processing on a final, speaking, then listening (no playback acks)', async () => {
  const call = newCall();
  await call.start();
  const before = call.ofType('state').length;
  await call.say('my brakes squeak');
  assert.deepEqual(call.ofType('state').slice(before).map((s) => s.value), ['processing', 'speaking', 'listening']);
});

test('with playback acks, listening comes when the last clause has played', async () => {
  const call = newCall({ playbackAcks: true });
  await call.start();
  assert.equal(call.ofType('state').slice(-1)[0].value, 'speaking');
  call.played(call.lastSay());
  assert.equal(call.ofType('state').slice(-1)[0].value, 'listening');
});

test('the call follows the caller into another language, the way V1 does', async () => {
  const call = newCall();
  await call.start();
  await call.say('என் கார் ஏசி கூலிங் ஆகல', { lang: 'ta' });
  assert.equal(call.lastSay().lang, 'ta');
  assert.equal(call.lastText(), 'எந்த கார், எந்த வருட மாடல்?');
  await call.say('Kannada please');
  await call.say('swift 2019');
  assert.equal(call.lastSay().lang, 'kn');
  assert.match(call.lastText(), /^2019 ಮಾಡೆಲ್ ಸ್ವಿಫ್ಟ್, ಮತ್ತು /);
});

test('a short reply in another script does not switch the language', async () => {
  const call = newCall();
  await call.start();
  await call.say('my brakes squeak');
  await call.say('ಸ್ವಿಫ್ಟ್ 2019', { lang: 'kn' });
  assert.equal(call.lastSay().lang, 'en');
});

test('a Hindi call: greeting, quotation and link in Hindi, numbers from the table', async () => {
  const mock = createAppMock({ clock, seed: 'demo' });
  const call = createTextCall({ lang: 'hi', phone: '+919800000001', clock, mock });
  await call.start();
  assert.match(call.lastText(), /^CarFix में आपका स्वागत है।/);
  await call.say('मेरी स्विफ्ट के ब्रेक में आवाज़ आ रही है');
  await call.say('2019');
  await call.say('हाँ');
  assert.match(call.lastText(), /रुपये है: पार्ट्स [\d,]+, लेबर [\d,]+।/);
  await call.say('हाँ जी भेज दो');
  assert.equal(mock.listInbox('cust-priya').length, 2);
  assert.equal(call.lastText(), 'भेज दिया। उसे खोलकर समय चुनिए और UPI से पेमेंट कीजिए। CarFix को कॉल करने के लिए धन्यवाद। नमस्ते।');
});

test('every event is emitted and posted to the app, and opIds are never reused', async () => {
  const call = newCall();
  await call.start();
  await call.say('my Swift brakes squeak');
  await call.say('2019');
  await call.say('yes');
  await call.say('yes');
  const names = call.events().map((e) => e.name);
  for (const n of ['call.started', 'call.turn.final', 'call.quote.spoken', 'call.ended']) assert.ok(names.includes(n), n);
  const posted = call.mock.listEvents(call.callId);
  assert.equal(posted.length, names.length);
  assert.ok(posted.every((e) => e.eventId && e.at && e.type && e.callId === call.callId));
  const opIds = call.mock.calls.map((c) => c.arg && c.arg.opId).filter(Boolean);
  assert.equal(new Set(opIds).size, opIds.length);
  assert.equal(call.violations.length, 0, 'every command followed the contract');
});

test('hanging up mid-turn stops the turn: nothing is said or sent afterwards', async () => {
  let release;
  const extractor = { model: 'fake', extract: () => new Promise((r) => (release = () => r(reply({ answer: 'yes' })))) };
  const call = newCall({ extractor, modelTimeoutMs: 1000 });
  await call.start();
  const turn = call.say('hmm it is weird');
  await sleep(10);
  await call.conductor.end('caller_hung_up');
  release();
  await turn;
  assert.equal(call.ended().reason, 'caller_hung_up');
  assert.equal(call.says().length, 1, 'only the greeting');
  assert.equal(call.ofType('ended').length, 1);
});

test('a model "yes" is not consent: the link needs a yes the rules heard', async () => {
  const extractor = { model: 'fake', extract: async () => reply({ answer: 'yes' }) };
  const call = newCall({ extractor });
  await call.start();
  await call.say('my Swift brakes squeak');
  await call.say('2019');
  await call.say('yes');
  await call.say('alright then go on');
  assert.equal(call.mock.listInbox('cust-priya').length, 0);
  assert.equal(call.lastText(), 'Shall I send the booking link to your WhatsApp?');
});
