'use strict';

// Live test, 13 Dec 2026: a Tamil caller asked for "நேற்று" (yesterday); the agent repeated
// the offer word for word, then jumped to tomorrow, and never said why.

const test = require('node:test');
const assert = require('node:assert/strict');
const { play, call } = require('./helpers');
const { PHRASES } = require('../server/phrases');

const turn = (r, text) => call.handleTurn(r.callId, text);
const atOffer = (lang, words) => play(lang, words);

test('Yesterday on the offer: told it has passed, then the offer; twice: other times; three times: a person', async () => {
  const r = await atOffer('ta', ['Ennoda windscreen udainju pochu.', 'Ford Mustang.', 'Koramangala-la irukku.']);
  assert.equal(r.agent.step, 'choose');
  const one = await turn(r, 'இல்லை, எனக்கு இன்னைக்கு வேணாம், நேற்று தான் வேணும்.');
  assert.ok(one.say.startsWith(PHRASES.ta.pastDay), one.say);
  assert.equal(one.agent.step, 'choose');
  const two = await turn(r, 'இல்லை, நேற்று காலையில் 10 மணிக்கு வரணும்.');
  assert.ok(two.say.startsWith(PHRASES.ta.pastDay), two.say);
  assert.equal(two.agent.step, 'pickTime', 'a list of times, not the same line');
  assert.notEqual(two.say, one.say);
  const three = await turn(r, 'நேத்து புக் பண்ணு');
  assert.equal(three.agent.step, 'offerPerson');
});

test('The day named last is the one meant: "not yesterday, tomorrow morning" books tomorrow', async () => {
  const r = await atOffer('en', ['my brakes are squeaking', 'Swift', 'Koramangala']);
  const x = await turn(r, 'not yesterday, tomorrow morning');
  assert.match(x.say, /tomorrow, 9 to 11 am/);
  const y = await atOffer('en', ['my brakes are squeaking', 'Swift', 'Koramangala']);
  assert.ok((await turn(y, 'can you come yesterday')).say.startsWith(PHRASES.en.pastDay));
});

test('"Not today" never repeats the same offer: the next day\'s times', async () => {
  const r = await atOffer('en', ['my brakes are squeaking', 'Swift', 'Koramangala']);
  assert.match(r.say, /today/);
  const x = await turn(r, 'not today');
  assert.equal(x.agent.step, 'pickTime');
  assert.match(x.say, /tomorrow/);
  assert.doesNotMatch(x.say, /\btoday\b/);
});

test('The past-day line exists in all five languages', () => {
  for (const lang of ['en', 'hi', 'kn', 'ta', 'te']) assert.ok(PHRASES[lang].pastDay, lang);
});

test('A day turned down is never offered again, even after "another time"', async () => {
  const r = await atOffer('ta', ['Ennoda windscreen udainju pochu.', 'Ford Mustang.', 'Koramangala-la irukku.']);
  await turn(r, 'வேற நேரம்');
  const x = await turn(r, 'இன்னைக்கு வேணாம்');
  assert.doesNotMatch(x.say, /இன்று/, x.say);
  assert.match(x.say, /நாளை/, x.say);
});
