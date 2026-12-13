'use strict';

// Live test, 13 Dec 2026: a Tamil caller said "மஹிந்திரா" (Mahindra), which holds "ஹிந்தி"
// (Hindi); the call switched to Hindi, and a repeated question stayed in Hindi after
// the caller switched back.

const test = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../server/rules');
const { play, call } = require('./helpers');

test('A language is asked for only by its name at the start of a word, not inside a car or a country', () => {
  const cases = {
    'என்னோட கார் வந்து மஹிந்திரா எஸ்யூவி எக்ஸ் 9.': null,
    'Mahindra XUV 700': null,
    'இந்தியா': null,
    'இந்தியன் ஆயில்': null,
    'ಹಿಂದಿನ ಬುಕಿಂಗ್': null,
    'ಕನ್ನಡಕ': null,
    'ஹிந்தில பேசு': 'hi',
    'ஹிந்தியில பேசுங்க': 'hi',
    'இந்தியில சொல்லுங்க': 'hi',
    'தமிழ்ல பேசு': 'ta',
    'in hindi please': 'hi',
    'ಹಿಂದಿಯಲ್ಲಿ ಮಾತಾಡಿ': 'hi',
    'ಕನ್ನಡದಲ್ಲಿ ಮಾತಾಡಿ': 'kn',
    'हिंदी में बोलो': 'hi',
    'తెలుగులో మాట్లాడండి': 'te',
  };
  for (const [text, want] of Object.entries(cases)) assert.equal(rules.detectLanguageAsked(rules.normalize(text)), want, text);
});

test('A Tamil caller naming a Mahindra stays in Tamil', async () => {
  const r = await play('ta', ['டயர் பஞ்சர் ஆச்சு', 'என்னோட கார் வந்து மஹிந்திரா எஸ்யூவி எக்ஸ் 9.']);
  assert.equal(r.agent.languageId, 'ta');
  assert.match(r.say, /[஀-௿]/);
  assert.doesNotMatch(r.say, /[ऀ-ॿ]/);
});

test('After a switch back to Tamil, the question we were on is asked again in Tamil, not Hindi', async () => {
  const r = await play('hi', ['टायर पंचर हो गया', 'स्विफ्ट']);
  assert.equal(r.agent.step, 'area');
  // The live caller's words: "why are you speaking Hindi? Speak Tamil."
  const back = await call.handleTurn(r.callId, 'சிட்டி மாறிடுச்சுடா, எதுக்கு ஹிந்தில பேசுற? தமிழ்ல பேசு.');
  assert.equal(back.lang, 'ta');
  assert.doesNotMatch(back.say, /[\u0900-\u097F]/, back.say);
});
