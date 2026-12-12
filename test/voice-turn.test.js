'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeClock } = require('./voice-helpers');
const { createTurnMerger, soundsUnfinished } = require('../server/voice/turn');

function setup(holds) {
  const clock = fakeClock();
  const turns = [];
  const m = createTurnMerger({ clock, holds, onTurn: (t) => turns.push(t) });
  return { clock, turns, m };
}

test('A complete sentence is handed on after the short hold, not before', () => {
  const { clock, turns, m } = setup();
  m.speechStart();
  m.speechEnd();
  m.segment('My AC is not cooling.', 'en');
  clock.advance(300);
  assert.equal(turns.length, 0);
  clock.advance(60);
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0], { text: 'My AC is not cooling.', lang: 'en', segments: 1 });
});

test('A pause after "engine and" does not split the turn', () => {
  const { clock, turns, m } = setup();
  m.speechStart();
  m.speechEnd();
  m.segment('The engine is making noise and', 'en');
  clock.advance(1000); // a long pause, but shorter than the long hold
  assert.equal(turns.length, 0);
  m.speechStart();
  m.speechEnd();
  m.segment('the AC is not cooling.', 'en');
  clock.advance(400);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, 'The engine is making noise and the AC is not cooling.');
  assert.equal(turns[0].segments, 2);
});

test('After a joining word, the long hold still ends the turn if nothing follows', () => {
  const { clock, turns, m } = setup();
  m.segment('brake noise and.', 'en'); // speech to text put a full stop at the pause
  clock.advance(1399);
  assert.equal(turns.length, 0);
  clock.advance(1);
  assert.equal(turns.length, 1);
});

test('Speech during the hold extends it until the caller stops', () => {
  const { clock, turns, m } = setup();
  m.segment('My car is a Swift', 'en');
  clock.advance(200);
  m.speechStart(); // still talking
  clock.advance(3000);
  assert.equal(turns.length, 0);
  m.speechEnd();
  clock.advance(349);
  assert.equal(turns.length, 0);
  m.segment('from 2019.', 'en');
  clock.advance(350);
  assert.deepEqual(turns.map((t) => t.text), ['My car is a Swift from 2019.']);
});

test('A caller who keeps talking without a new piece is handed on after the speaking cap', () => {
  const { clock, turns, m } = setup({ speaking: 5000 });
  m.segment('There is smoke', 'en');
  m.speechStart();
  clock.advance(4999);
  assert.equal(turns.length, 0);
  clock.advance(1);
  assert.equal(turns.length, 1);
});

test('Fillers, joining words and one-word fragments get the long hold in all five languages', () => {
  const unfinished = [
    'um', 'my car is uh', 'the brakes, and', 'also', 'gaadi garam ho rahi hai aur', 'इंजन में आवाज़ और',
    'brake mattu', 'ಬ್ರೇಕ್ ಮತ್ತು', 'AC velai seiyala aana', 'ஏசி வேலை செய்யல ஆனா', 'brake apram',
    'engine sound inka', 'ఇంజన్ సౌండ్ ఇంకా', 'Swift', 'brake...', 'the clutch,',
  ];
  for (const text of unfinished) assert.equal(soundsUnfinished(text), true, text);
  const finished = ['yes', 'Haan', 'illa', 'ಹೌದು', 'சரி', 'అవును', '2019', 'My AC is not cooling', 'ನನ್ನ ಕಾರು ಸ್ಟಾರ್ಟ್ ಆಗ್ತಿಲ್ಲ'];
  for (const text of finished) assert.equal(soundsUnfinished(text), false, text);
});

test('A one-word answer like "yes" commits after the short hold', () => {
  const { clock, turns, m } = setup();
  m.segment('yes', 'en');
  clock.advance(350);
  assert.equal(turns.length, 1);
  m.segment('Swift', 'en');
  clock.advance(350);
  assert.equal(turns.length, 1); // a lone car name might go on: long hold
  clock.advance(1050);
  assert.equal(turns.length, 2);
});

test('flush hands on at once; cancel drops; the newest language wins; empty finals are ignored', () => {
  const { clock, turns, m } = setup();
  assert.equal(m.flush(), null);
  m.segment('', 'en');
  clock.advance(5000);
  assert.equal(turns.length, 0);
  m.segment('Brake problem', 'en');
  m.segment('ಮತ್ತು ಎಸಿ', 'kn');
  assert.deepEqual(m.peek(), { text: 'Brake problem ಮತ್ತು ಎಸಿ', lang: 'kn' });
  const turn = m.flush();
  assert.equal(turn.lang, 'kn');
  assert.equal(turns.length, 1);
  m.segment('something', 'en');
  m.cancel();
  clock.advance(5000);
  assert.equal(turns.length, 1);
  assert.equal(clock.pending, 0);
});

test('Fast answers (CARFIX_TURN_FAST_ANSWERS): a lone yes, no or number goes at once; "yes but" and "engine and" still wait', () => {
  const { isQuickAnswer } = require('../server/voice/turn');
  for (const t of ['yes', 'No.', 'okay', 'haan', 'नहीं', 'illa', 'ಹೌದು', 'ஆமா', 'சரி', 'avunu', 'లేదు', '2019', '3']) assert.equal(isQuickAnswer(t), true, t);
  for (const t of ['yes but', 'engine and', 'Swift', 'yes please', 'hello', 'two thousand']) assert.equal(isQuickAnswer(t), false, t);

  const fast = (() => {
    const clock = fakeClock();
    const turns = [];
    const m = createTurnMerger({ clock, fastAnswers: true, onTurn: (t) => turns.push(t) });
    return { clock, turns, m };
  })();
  fast.m.segment('yes', 'en');
  assert.equal(fast.turns.length, 0, 'not inside segment(): the caller\'s final goes out first');
  fast.clock.advance(0);
  assert.deepEqual(fast.turns.map((t) => t.text), ['yes']);
  fast.m.segment('2019', 'en');
  fast.clock.advance(0);
  assert.equal(fast.turns.at(-1).text, '2019');

  fast.m.segment('yes but', 'en');
  fast.clock.advance(1399);
  assert.equal(fast.turns.length, 2, '"yes but" waits for the long hold');
  fast.clock.advance(1);
  assert.equal(fast.turns.length, 3);

  fast.m.segment('the engine and', 'en');
  fast.clock.advance(300);
  fast.m.segment('yes', 'en'); // a yes after something held is not a lone answer
  fast.clock.advance(0);
  assert.equal(fast.turns.length, 3);
  fast.clock.advance(350);
  assert.equal(fast.turns.at(-1).text, 'the engine and yes');

  // Still talking: no early commit.
  fast.m.speechStart();
  fast.m.segment('no', 'en');
  fast.clock.advance(100);
  assert.equal(fast.turns.length, 4);
  fast.m.speechEnd();
  fast.clock.advance(0);
  assert.equal(fast.turns.at(-1).text, 'no');

  // Off (the default): "yes" waits for the short hold.
  const { clock, turns, m } = setup();
  m.segment('yes', 'en');
  clock.advance(349);
  assert.equal(turns.length, 0);
  clock.advance(1);
  assert.equal(turns.length, 1);
});
