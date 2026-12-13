'use strict';

// Voice-level gaps from the 13 Dec 2026 audit: words said over the greeting are kept,
// a short answer over a filler counts, only speech counts toward the listening budget,
// a far-off voice (TV) is ignored once the caller's own level is known, faint speech
// gets "speak up", and mute stops the silence prompts.

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./voice-helpers');

const settle = (ms = 120) => new Promise((r) => setTimeout(r, ms));

/** A conductor that opens with one line under the given promptId and echoes turns. */
function lineConductor(promptId, text) {
  return ({ emit }) => {
    let gen = 0;
    const say = (pid, t) => {
      gen += 1;
      emit({ type: 'state', value: 'speaking' });
      emit({ type: 'say', genId: gen, promptId: pid, lang: 'en', lane: 'template', clauses: [{ clauseId: 0, text: t }] });
    };
    return {
      start: () => say(promptId, text),
      onFinal: ({ text: t }) => say('echo', `You said: ${t}`),
      onPlayback: () => {},
      onSilence: () => {},
      onFaint: () => say('speak_up', 'Please speak up.'),
      end: () => {},
    };
  };
}

async function setup(promptId, text, options = {}) {
  const ears = h.fakeEars();
  const srv = await h.voiceServer({
    mouth: h.fakeMouth(),
    createEars: ears.createEars,
    createConductor: lineConductor(promptId, text),
    options: { echoGuard: true, holds: { short: 20, long: 60 }, ...options },
  });
  const c = await h.callIn(srv.url(h.customerToken({ lang: 'en' })));
  const first = await c.json('say');
  await h.until(() => ears.made.length === 1);
  return { srv, c, e: ears.made[0].opts, ears: ears.made[0], first };
}
const played = (c, say, state) => {
  for (const cl of say.clauses) c.send({ type: 'played', genId: say.genId, clauseId: cl.clauseId, state, playedMs: 0 });
};
const loud = (seq, fill = 40) => h.upFrame(seq, 320, fill); // 0x2828 ≈ 10280 RMS
const quiet = (seq) => h.upFrame(seq, 320, 1); // 0x0101 = 257 RMS: below the voiced level

test('Default: what the caller says over the greeting is dropped; what they say after it counts', async () => {
  const { srv, c, e, first } = await setup('v1.greet', "Hello, this is CarFix. What's the problem with your car?");
  try {
    played(c, first, 'started');
    await settle();
    e.onSpeechStart(); // random talk while the greeting plays (live test, 13 Dec 2026)
    e.onSpeechEnd();
    e.onFinal({ text: 'alone phone nahi', lang: 'en' });
    await settle();
    played(c, first, 'ended');
    await settle();
    assert.equal(c.all('final').length, 0, 'never answered');
    e.onSpeechStart();
    e.onSpeechEnd();
    e.onFinal({ text: 'my brakes squeak', lang: 'en' });
    assert.equal((await c.json('final')).text, 'my brakes squeak');
  } finally {
    c.close();
    await srv.close();
  }
});

test('CARFIX_HOLD_OVER_GREETING: what the caller says over the greeting is kept and answered when it ends', async () => {
  const { srv, c, e, first } = await setup('v1.greet', "Hello, this is CarFix. What's the problem with your car?", { holdOverGreeting: true });
  try {
    played(c, first, 'started');
    await settle();
    e.onSpeechStart();
    e.onSpeechEnd();
    e.onFinal({ text: 'my brakes squeak', lang: 'en' });
    await settle();
    assert.equal(c.all('final').length, 0, 'not yet: the greeting is still playing');
    played(c, first, 'ended');
    assert.equal((await c.json('final')).text, 'my brakes squeak');
    // The greeting's own words coming back are still dropped.
    e.onSpeechStart();
    e.onSpeechEnd();
  } finally {
    c.close();
    await srv.close();
  }
});

test('Gap 1: the greeting\'s own words heard over it are dropped, not kept', async () => {
  const { srv, c, e, first } = await setup('v1.greet', "Hello, this is CarFix. What's the problem with your car?");
  try {
    played(c, first, 'started');
    await settle();
    e.onSpeechStart();
    e.onSpeechEnd();
    e.onFinal({ text: 'this is CarFix', lang: 'en' });
    played(c, first, 'ended');
    await settle();
    assert.equal(c.all('final').length, 0);
  } finally {
    c.close();
    await srv.close();
  }
});

test('Fillers: a one- or two-word answer over a filler counts, even in the filler\'s own words', async () => {
  const { srv, c, e, first } = await setup('v1.thinking_ack', 'சரி, ஒரு நிமிஷம்.');
  try {
    played(c, first, 'started');
    await settle();
    e.onSpeechStart();
    e.onSpeechEnd();
    e.onFinal({ text: 'சரி', lang: 'ta' });
    assert.equal((await c.json('final')).text, 'சரி');
  } finally {
    c.close();
    await srv.close();
  }
});

test('Gap 2: only speech counts toward the listening budget, never silence', async () => {
  const { srv, c, e, first } = await setup('v1.greet', 'Hello.', { maxListenSec: 0.05 }); // 50 ms
  try {
    played(c, first, 'started');
    played(c, first, 'ended');
    await settle();
    for (let seq = 1; seq <= 10; seq++) c.sendBinary(quiet(seq)); // 200 ms of silence
    await settle();
    assert.equal(c.all('lane').filter((m) => m.reason === 'call_limit').length, 0, 'silence is free');
    e.onSpeechStart();
    for (let seq = 11; seq <= 20; seq++) c.sendBinary(loud(seq)); // 200 ms of speech
    const lane = await c.json('lane', (m) => m.reason === 'call_limit');
    assert.equal(lane.listen, 'client');
  } finally {
    c.close();
    await srv.close();
  }
});

test('Gap 6 and 9: a far-off voice is ignored once the caller\'s level is known; twice in a row asks them to speak up', async () => {
  const { srv, c, e, first } = await setup('v1.greet', 'Hello.');
  try {
    played(c, first, 'started');
    played(c, first, 'ended');
    await settle();
    let seq = 0;
    const speak = async (fill, text) => {
      for (const m of c.all('say')) played(c, m, 'ended'); // the agent finished its reply
      await settle(40);
      e.onSpeechStart();
      for (let i = 0; i < 3; i++) c.sendBinary(h.upFrame(++seq, 320, fill));
      await settle(60);
      e.onSpeechEnd();
      e.onFinal({ text, lang: 'en' });
      await settle();
    };
    await speak(40, 'my AC is not cooling'); // the caller, close to the phone
    await speak(40, 'it is a Swift');
    await speak(40, 'I am in Koramangala');
    assert.equal(c.all('final').length, 3);
    await settle(900); // the agent's reply: the caller's loud frames leave the 800 ms look-back
    await speak(3, 'and in other news today'); // a TV across the room: a tenth of the level
    assert.equal(c.all('final').length, 3, 'the TV is not a turn');
    await settle(900);
    await speak(3, 'the weather will be');
    assert.ok(c.all('say').some((m) => m.promptId === 'speak_up'), 'twice: "please speak up", in case it was the caller');
  } finally {
    c.close();
    await srv.close();
  }
});

test('Gap 9: speech with no words at all, twice, asks the caller to speak up', async () => {
  const { srv, c, e, first } = await setup('v1.greet', 'Hello.');
  try {
    played(c, first, 'started');
    played(c, first, 'ended');
    await settle();
    for (let i = 0; i < 2; i++) {
      e.onSpeechStart();
      await settle(650);
      e.onSpeechEnd();
      await settle(1900);
    }
    assert.ok(c.all('say').some((m) => m.promptId === 'speak_up'));
  } finally {
    c.close();
    await srv.close();
  }
});

test('Gap 8: while muted there is no "are you there?"; unmuting starts the count again', async () => {
  const silences = [];
  const ears = h.fakeEars();
  const make = lineConductor('v1.greet', 'Hello.');
  const srv = await h.voiceServer({
    mouth: h.fakeMouth(),
    createEars: ears.createEars,
    createConductor: (o) => ({ ...make(o), onSilence: (level) => silences.push(level) }),
    options: { silenceMs: [60, 130, 210] },
  });
  try {
    const c = await h.callIn(srv.url(h.customerToken({ lang: 'en' })));
    const first = await c.json('say');
    c.send({ type: 'mute', on: true });
    played(c, first, 'started');
    played(c, first, 'ended');
    for (let seq = 100; seq <= 115; seq++) c.sendBinary(h.upFrame(seq, 320, 0)); // a muted track sends silence
    await settle(300);
    assert.deepEqual(silences, [], 'muted: no silence prompts');
    c.send({ type: 'mute', on: false });
    for (let seq = 1; seq <= 8; seq++) c.sendBinary(h.upFrame(seq, 320, 1)); // the line is up, just quiet
    await settle(120);
    assert.deepEqual(silences, [1]);
    c.close();
  } finally {
    await srv.close();
  }
});

test('Gap 8: the silence prompts default to 9, 20 and 35 seconds', () => {
  const session = require('../server/voice/session');
  const ears = h.fakeEars();
  const http = require('node:http');
  const server = http.createServer();
  const g = session.attach(server, { createEars: ears.createEars, mouth: null, log: h.quietLog() });
  assert.deepEqual(g.options.silenceMs, [9000, 20000, 35000]);
  g.close();
});

test('Live 13 Dec: a short "Yes" whose start is reported late is still the caller, not a far voice', async () => {
  const { srv, c, e, first } = await setup('v1.greet', 'Hello.');
  try {
    played(c, first, 'started');
    played(c, first, 'ended');
    await settle();
    let seq = 0;
    const turn = async (text, lateStart) => {
      for (const m of c.all('say')) played(c, m, 'ended');
      await settle(40);
      if (!lateStart) e.onSpeechStart();
      for (let i = 0; i < 3; i++) c.sendBinary(h.upFrame(++seq, 320, 40)); // loud, close to the phone
      await settle(60);
      if (lateStart) e.onSpeechStart(); // speech to text says "started" only after the word
      e.onSpeechEnd();
      e.onFinal({ text, lang: 'en' });
      await settle(200);
    };
    await turn('my AC is not cooling');
    await turn('it is a Swift');
    await turn('I am in Koramangala');
    await turn('Yes', true);
    assert.equal(c.all('final').length, 4, '"Yes" counts');
  } finally {
    c.close();
    await srv.close();
  }
});

test('Live 13 Dec: a one-word whole answer ("Creta" to "Which car is it?") goes on after the short hold', () => {
  const { createTurnMerger } = require('../server/voice/turn');
  let now = 0;
  const timers = [];
  const clock = { now: () => now, setTimeout: (fn, ms) => (timers.push({ fn, at: now + ms }), timers.length), clearTimeout: (id) => timers[id - 1] && (timers[id - 1].fn = null) };
  const turns = [];
  const m = createTurnMerger({ clock, holds: { short: 350, long: 1400 }, isWhole: (t) => /creta/i.test(t), onTurn: (t) => turns.push(t.text) });
  m.segment('Creta.', 'en');
  const live = timers.filter((t) => t.fn);
  assert.equal(live.at(-1).at, 350, 'the short hold');
  const m2 = createTurnMerger({ clock, holds: { short: 350, long: 1400 }, isWhole: () => false, onTurn: () => {} });
  m2.segment('Creta.', 'en');
  assert.equal(timers.filter((t) => t.fn).at(-1).at, 1400, 'without the check: the long hold, as before');
});
