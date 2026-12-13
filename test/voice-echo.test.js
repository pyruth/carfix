'use strict';

// The echo guard (server/voice/session.js): the agent's own voice coming back through the
// caller's speaker, or talk in the room while the agent speaks, never becomes a turn.
// Found in the live calls of 13 Dec: the greeting said "இது CarFix" and the next "caller"
// line was "CarFix.".

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./voice-helpers');

async function setup() {
  const ears = h.fakeEars();
  const srv = await h.voiceServer({ mouth: h.fakeMouth(), createEars: ears.createEars, options: { echoGuard: true, holds: { short: 20, long: 60 } } });
  const c = await h.callIn(srv.url(h.customerToken({ lang: 'en' })));
  const greet = await c.json('say');
  await h.until(() => ears.made.length === 1);
  return { srv, c, e: ears.made[0].opts, greet };
}

const played = (c, say, state) => {
  for (const cl of say.clauses) c.send({ type: 'played', genId: say.genId, clauseId: cl.clauseId, state, playedMs: 0 });
};
const settle = () => new Promise((r) => setTimeout(r, 150));

test('Echo guard: speech that starts while the agent is speaking, with no interruption, is not a turn', async () => {
  const { srv, c, e, greet } = await setup();
  try {
    played(c, greet, 'started');
    await settle();
    e.onSpeechStart(); // the greeting is still playing
    e.onSpeechEnd();
    e.onFinal({ text: 'CarFix.', lang: 'en' });
    await settle();
    assert.equal(c.all('final').length, 0, 'the agent never hears itself');
  } finally {
    c.close();
    await srv.close();
  }
});

test('Echo guard: speech after the agent stopped counts at once, even in the agent\'s own words', async () => {
  const { srv, c, e, greet } = await setup();
  try {
    played(c, greet, 'started');
    played(c, greet, 'ended');
    await settle(); // the reports travel over the socket; the fake ears are called directly
    e.onSpeechStart();
    e.onSpeechEnd();
    e.onFinal({ text: 'yes book it', lang: 'en' });
    assert.equal((await c.json('final')).text, 'yes book it');
  } finally {
    c.close();
    await srv.close();
  }
});

test('Echo guard: a real interruption counts; one set off by the agent\'s own words does not', async () => {
  const { srv, c, e, greet } = await setup();
  try {
    played(c, greet, 'started');
    c.send({ type: 'barge_in', genId: greet.genId, clauseId: 0, playedMs: 500 });
    await settle();
    e.onSpeechStart();
    e.onSpeechEnd();
    e.onFinal({ text: 'my brakes squeak badly', lang: 'en' });
    assert.equal((await c.json('final')).text, 'my brakes squeak badly');

    const reply = await c.json('say', (m) => m.genId > greet.genId);
    played(c, reply, 'started');
    c.send({ type: 'barge_in', genId: reply.genId, clauseId: 0, playedMs: 300 });
    await settle();
    e.onSpeechStart();
    e.onSpeechEnd();
    const words = reply.clauses.map((x) => x.text).join(' ').split(/\s+/).slice(0, 4).join(' ');
    e.onFinal({ text: words, lang: 'en' }); // the agent's own words came back and tripped the interruption
    await settle();
    assert.equal(c.all('final').length, 1, 'only the real interruption became a turn');
  } finally {
    c.close();
    await srv.close();
  }
});

/** A conductor that greets, then answers every turn with only a filler (the reply still "on its way"). */
function fillerConductor({ emit }) {
  let genId = 0;
  return {
    async start() {
      genId += 1;
      emit({ type: 'say', genId, promptId: 'greet', lang: 'en', lane: 'template', clauses: [{ clauseId: 0, text: 'Which car is it?' }] });
    },
    async onFinal() {
      genId += 1;
      emit({ type: 'say', genId, promptId: 'v1.thinking_ack', lang: 'en', lane: 'template', clauses: [{ clauseId: 0, text: 'Okay, one moment.' }], cache: true });
    },
    onPartial() {},
    onPlayback() {},
    onSilence() {},
    end() {},
  };
}

test('Echo guard: over a filler, a short answer counts; the filler coming back does not', async () => {
  const ears = h.fakeEars();
  const srv = await h.voiceServer({ mouth: h.fakeMouth(), createEars: ears.createEars, createConductor: fillerConductor, options: { echoGuard: true, holds: { short: 20, long: 60 } } });
  const c = await h.callIn(srv.url(h.customerToken({ lang: 'en' })));
  try {
    const greet = await c.json('say');
    await h.until(() => ears.made.length === 1);
    const e = ears.made[0].opts;
    played(c, greet, 'started');
    played(c, greet, 'ended');
    await settle();
    e.onSpeechStart();
    e.onSpeechEnd();
    e.onFinal({ text: 'my brakes squeak', lang: 'en' });
    assert.equal((await c.json('final')).text, 'my brakes squeak');

    const filler = await c.json('say', (m) => m.promptId === 'v1.thinking_ack');
    played(c, filler, 'started');
    await settle();
    e.onSpeechStart(); // the filler is still playing
    e.onSpeechEnd();
    e.onFinal({ text: 'okay one moment', lang: 'en' }); // the filler's own voice
    await settle();
    assert.equal(c.all('final').length, 1, 'the filler coming back is not a turn');

    e.onSpeechStart(); // still playing: the caller adds the car
    e.onSpeechEnd();
    e.onFinal({ text: 'Swift', lang: 'en' });
    await h.until(() => c.all('final').length === 2);
    assert.equal(c.all('final')[1].text, 'Swift');
  } finally {
    c.close();
    await srv.close();
  }
});
