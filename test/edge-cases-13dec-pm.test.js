'use strict';

// Edge cases found on 13 Dec 2026 (afternoon), with Claude on: each did the wrong thing.

const test = require('node:test');
const assert = require('node:assert/strict');
const { call, play } = require('./helpers');
const config = require('../server/config');
const { PHRASES } = require('../server/phrases');

const atOffer = () => play('en', ['my brakes are squeaking', 'Swift', 'Koramangala']);
const booked = async () => {
  const r = await atOffer();
  await call.handleTurn(r.callId, 'yes book it');
  return r;
};
const turn = (r, t) => call.handleTurn(r.callId, t);

test('A question at the offer is never a yes: "ok but how much exactly" does not book', async () => {
  for (const said of ['ok but how much exactly', 'haan kitna hoga', 'ஆமா எவ்வளவு ஆகும்', 'yes, when will he come?']) {
    const r = await atOffer();
    const x = await turn(r, said);
    assert.equal(x.agent.status, 'in_progress', said);
    assert.notEqual(x.agent.step, 'anythingElse', `${said}: ${x.say}`);
    assert.ok(!x.agent.booking, said);
  }
  const r = await atOffer();
  assert.equal((await turn(r, 'yes book it, how long will it take')).agent.step, 'anythingElse', '"book" still books');
});

test('"Can you do it for 2000" gets the price answer and the same offer, not another time', async () => {
  const r = await atOffer();
  const before = r.say.match(/A mechanic can come [^.]+\./)[0];
  const x = await turn(r, 'can you do it for 2000');
  assert.ok(x.say.startsWith(PHRASES.en.faqDiscount), x.say);
  assert.ok(x.say.includes(before), x.say);
});

test('"Let me ask my wife and call back": a polite goodbye, nothing booked', async () => {
  const r = await atOffer();
  const x = await turn(r, 'let me ask my wife and call back');
  assert.ok(x.say.startsWith(PHRASES.en.laterOk), x.say);
  assert.equal(x.agent.status, 'quoted');
});

test('"I\'m busy, call me back": noted, then a goodbye', async () => {
  const r = call.startCall({ lang: 'en' });
  const x = await turn(r, 'I am busy now, can you call me back in an hour');
  assert.equal(x.agent.status, 'quoted');
  assert.match(x.say, /^Sure/);
});

test('A time said with the problem is used for the first offer; "at 4:30 pm" is the 3 to 5 pm window', async () => {
  const r = call.startCall({ lang: 'en' });
  const x = await turn(r, 'brake noise on my Creta in Indiranagar, can someone come tomorrow morning');
  assert.match(x.say, /tomorrow, (9 to 11|11 am to 1)/, x.say);
  const o = await atOffer();
  const y = await turn(o, 'at 4:30 pm');
  assert.match(y.say, /3 to 5 pm/, y.say);
});

test('"Cancel the booking" right after booking asks to confirm, then cancels', async () => {
  const r = await booked();
  const x = await turn(r, 'cancel the booking');
  assert.equal(x.agent.step, 'remindCancel', x.say);
  const y = await turn(r, 'yes');
  assert.equal(y.agent.step, 'anythingElse', y.say);
  const bye = await turn(r, 'no');
  assert.notEqual(bye.agent.status, 'booked', 'the call no longer counts as booked');
});

test('Warranty, the mechanic\'s number, WhatsApp details and "when is the mechanic coming" are answered', async () => {
  const s = call.startCall({ lang: 'en' });
  assert.ok((await turn(s, 'is there any warranty on the repair')).say.startsWith(PHRASES.en.faqWarranty));
  const n = call.startCall({ lang: 'en' });
  assert.ok((await turn(n, 'when is the mechanic coming for my booking')).say.startsWith(PHRASES.en.faqWhenNoBooking));
  const b = await booked();
  assert.ok((await turn(b, 'what is the mechanic phone number')).say.startsWith(PHRASES.en.faqMechanicPhone));
  assert.ok((await turn(b, 'can you send me the details on WhatsApp')).say.startsWith(PHRASES.en.faqDetails));
});

test('A language we don\'t serve: told twice, then a person who speaks it; asked for, never switched to', async () => {
  const saved = config.languages;
  config.languages = ['en', 'hi', 'ta'];
  try {
    const r = call.startCall({ lang: 'en' });
    const kn = 'ನನ್ನ ಕಾರಿನ ಎಸಿ ಸರಿಯಾಗಿ ತಣ್ಣಗೆ ಆಗುತ್ತಿಲ್ಲ';
    const one = await turn(r, kn);
    assert.ok(one.say.startsWith(PHRASES.en.langNotServed), one.say);
    const two = await turn(r, kn);
    assert.ok(two.say.startsWith(PHRASES.en.langNotServed2), two.say);
    const three = await turn(r, kn);
    assert.equal(three.agent.handoffReason, 'language');
    assert.equal(three.say, PHRASES.kn.handoffLanguage);

    const a = call.startCall({ lang: 'ta' });
    await turn(a, 'Kannada la pesu');
    assert.equal(call.getCall(a.callId).lang, 'ta');
    const again = await turn(a, 'Kannada la pesu');
    assert.equal(again.agent.handoffReason, 'language');
  } finally {
    config.languages = saved;
  }
});

test('A question at the car step is answered, not counted as a car miss (rules only, no Claude)', async () => {
  for (const said of ['what time do you open?', 'how long will it take?']) {
    const r = await play('en', ['my AC is not cooling']);
    assert.equal(r.agent.step, 'car');
    const x = await call.handleTurn(r.callId, said);
    assert.doesNotMatch(x.say, /didn't get the car name/, `${said}: ${x.say}`);
    assert.match(x.say, /Which car is it/, `${said}: ${x.say}`);
  }
});

test('Opening hours in Tamil and Hindi get the fixed answer (no Claude needed)', async () => {
  const rules = require('../server/rules');
  for (const said of ['எத்தனை மணிக்கு திறப்பீங்க?', 'aap kitne baje khulte ho?', 'कितने बजे खुलते हो?']) {
    assert.equal(rules.ruleUnderstand(said, 'car').faq, 'hours', said);
  }
});
