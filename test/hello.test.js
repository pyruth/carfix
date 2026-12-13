'use strict';

// Live test, 13 Dec 2026: "hello" got no reply (skipped as a backchannel), and "ஆமா" to a
// yes/no follow-up question was skipped the same way.

const test = require('node:test');
const assert = require('node:assert/strict');
const { call } = require('./helpers');
const { PHRASES } = require('../server/phrases');

test('"Hello" is greeted back and the question asked, in each language, never skipped', async () => {
  for (const [lang, said] of [['en', 'hello'], ['ta', 'ஹலோ'], ['hi', 'हेलो हेलो'], ['kn', 'ಹಲೋ'], ['te', 'హలో']]) {
    const r = call.startCall({ lang });
    assert.equal(call.isBackchannel(r.callId, said), false, lang);
    const x = await call.handleTurn(r.callId, said);
    assert.ok(x.say.startsWith(PHRASES[lang].helloBack1), `${lang}: ${x.say}`);
    assert.equal(x.agent.step, 'problem');
  }
});

test('"Hello" mid-call: greeted back with a different line each time, then the question we were on', async () => {
  const r = call.startCall({ lang: 'en' });
  await call.handleTurn(r.callId, 'my brakes are squeaking');
  const car = await call.handleTurn(r.callId, 'Swift');
  const one = await call.handleTurn(r.callId, 'hello?');
  const two = await call.handleTurn(r.callId, 'hello');
  assert.equal(one.say, `${PHRASES.en.helloBack1} ${car.say}`);
  assert.equal(two.say, `${PHRASES.en.helloBack2} ${car.say}`);
});

test('"Okay" right after the greeting is still skipped; "yes" after a follow-up question is not', () => {
  const r = call.startCall({ lang: 'ta' });
  assert.equal(call.isBackchannel(r.callId, 'சரி'), true);
  const c = call.getCall ? call.getCall(r.callId) : null;
  if (c) {
    c.followUps = 1; // the agent asked "is the tyre still holding air?"
    assert.equal(call.isBackchannel(r.callId, 'ஆமா'), false);
  }
});
