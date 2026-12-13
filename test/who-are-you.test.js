'use strict';

// Live test, 13 Dec 2026: "sorry, who's talking?", "யாரு நீங்க", "உன்னோட பேரு என்ன" got
// "Sorry, I did not catch that" instead of "I am CarFix…".

const test = require('node:test');
const assert = require('node:assert/strict');
const { call } = require('./helpers');

test('"Who are you / who is talking / your name" is answered with CarFix, in English, Tamil and Hindi', async () => {
  const asks = [
    ['en', "hello sorry who's talking"], ['en', 'who am I talking to'], ['en', 'who is this'],
    ['ta', 'யாரு நீங்க'], ['ta', 'yaaru neenga'], ['ta', 'unoda peru enna'], ['ta', 'உன்னோட பேரு என்ன'], ['ta', 'யாரு பேசுறது'],
    ['hi', 'aapka naam kya hai'], ['hi', 'आप कौन बोल रहे हैं'],
  ];
  for (const [lang, said] of asks) {
    const r = call.startCall({ lang });
    const x = await call.handleTurn(r.callId, said);
    assert.match(x.say, /CarFix/, `${lang} "${said}": ${x.say}`);
    assert.equal(x.agent.step, 'problem');
  }
});
