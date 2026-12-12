'use strict';

// Sarvam, with fetch stubbed out: no network, no cost.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers');
const config = require('../server/config');
const speech = require('../server/speech');

const realFetch = global.fetch;
test.beforeEach(() => {
  config.sarvamKey = 'test-key';
});
test.afterEach(() => {
  global.fetch = realFetch;
  config.sarvamKey = '';
});

const json = (status, body) => ({ ok: status < 300, status, json: async () => body });

test('Speech to text sends the clip with language detection and car/area hints', async () => {
  let sent;
  global.fetch = async (url, init) => {
    sent = { url, init };
    return json(200, { transcript: 'ನನ್ನ ಕಾರು', language_code: 'kn-IN', language_probability: 0.93 });
  };
  const out = await speech.transcribe(Buffer.alloc(4000));
  assert.deepEqual(out, { text: 'ನನ್ನ ಕಾರು', language: 'kn', probability: 0.93 });
  assert.equal(sent.url, 'https://api.sarvam.ai/speech-to-text');
  assert.equal(sent.init.headers['api-subscription-key'], 'test-key');
  const form = sent.init.body;
  assert.equal(form.get('model'), 'saaras:v4');
  assert.equal(form.get('language_code'), 'unknown');
  const terms = JSON.parse(form.get('keyterms'));
  assert.ok(terms.includes('Koramangala') && terms.includes('Creta'));
  assert.ok(terms.length <= 50);
});

test('If the hint list is rejected, it retries once without it', async () => {
  const forms = [];
  global.fetch = async (url, init) => {
    forms.push(init.body);
    return forms.length === 1 ? json(400, { error: { code: 'invalid_request_error' } }) : json(200, { transcript: 'hello', language_code: 'en-IN' });
  };
  const out = await speech.transcribe(Buffer.alloc(4000));
  assert.equal(out.text, 'hello');
  assert.equal(forms[1].get('keyterms'), null);
});

test('Text to speech returns MP3 audio and caches repeated phrases', async () => {
  let calls = 0;
  let body;
  global.fetch = async (url, init) => {
    calls += 1;
    body = JSON.parse(init.body);
    return json(200, { audios: [Buffer.from('fake-mp3').toString('base64')] });
  };
  const a = await speech.synthesize('ನಮಸ್ಕಾರ test phrase', 'kn');
  const b = await speech.synthesize('ನಮಸ್ಕಾರ test phrase', 'kn');
  assert.equal(a.mime, 'audio/mpeg');
  assert.equal(a.data.toString(), 'fake-mp3');
  assert.equal(b.data, a.data, 'the same audio, from the cache');
  assert.equal(b.cached, true, 'marked as saved audio, so it is not counted as spend');
  assert.equal(a.cached, undefined);
  assert.equal(calls, 1);
  assert.equal(body.language_code, 'kn-IN');
  assert.equal(body.model, 'bulbul:v4-flash');
  assert.equal(body.speaker, 'chaitra_kn_conversation');
  assert.equal(body.pace, 1);
  assert.equal(body.output_audio_codec, 'mp3');
  assert.equal(body.enable_preprocessing, true);
});

test('Each language gets its own voice; Tamil stays on bulbul:v3', () => {
  assert.deepEqual(speech.voiceFor('ta'), { model: 'bulbul:v3', speaker: 'ritu' });
  assert.equal(speech.voiceFor('te').model, 'bulbul:v4-flash');
  assert.equal(speech.voiceFor('xx').speaker, speech.VOICES.en.speaker);
});

test('Replies are split into sentences, but never inside a number', () => {
  assert.deepEqual(speech.splitSentences('Kaveri Auto Works: rated 4.6, today. Shall I book it?'), [
    'Kaveri Auto Works: rated 4.6, today.',
    'Shall I book it?',
  ]);
  assert.deepEqual(speech.splitSentences('हो गया। आपका नंबर CF1234 है।'), ['हो गया।', 'आपका नंबर CF1234 है।']);
});

test('Sarvam errors surface clearly', async () => {
  global.fetch = async () => json(429, { error: { code: 'insufficient_quota_error' } });
  await assert.rejects(speech.synthesize('another phrase', 'hi'), /429 \(insufficient_quota_error\)/);
});
