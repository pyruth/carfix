'use strict';

/**
 * Sarvam: the ears and the mouth.
 *
 *   transcribe(wav)      speech to text, with the language detected
 *   synthesize(text)     text to speech, a natural Indian voice
 *
 * Only the server talks to Sarvam, so the key never reaches the browser. If
 * Sarvam is not configured or fails, the browser's own speech takes over.
 */

const config = require('./config');
const { catalogue } = require('./pricing');
const { getLanguage } = require('./phrases');

const SARVAM_LANGS = { 'en-IN': 'en', 'hi-IN': 'hi', 'kn-IN': 'kn', 'ta-IN': 'ta', 'te-IN': 'te' };

// A natural voice for each language, following Sarvam's own recommendations.
// bulbul:v4-flash has conversation and customer-service voices for these four
// languages (and costs less). For Tamil it only has narration and ad voices,
// so Tamil uses bulbul:v3 with "ritu", Sarvam's recommended Tamil voice.
const VOICES = {
  en: { model: 'bulbul:v4-flash', speaker: 'ishita_en_customer' },
  hi: { model: 'bulbul:v4-flash', speaker: 'aparna_hi_customer' },
  kn: { model: 'bulbul:v4-flash', speaker: 'chaitra_kn_conversation' },
  te: { model: 'bulbul:v4-flash', speaker: 'kavitha_te_conversation' },
  ta: { model: 'bulbul:v3', speaker: 'ritu' },
};

/** The voice for a language. SARVAM_TTS_MODEL and SARVAM_TTS_SPEAKER, if both set, override every language. */
function voiceFor(lang) {
  if (config.ttsModel && config.ttsSpeaker) return { model: config.ttsModel, speaker: config.ttsSpeaker };
  return VOICES[lang] || VOICES.en;
}

// Words speech recognition should expect: car models and Bangalore areas.
// saaras:v4 accepts up to 50 terms of up to 64 characters.
const KEYTERMS = [
  config.brand,
  ...catalogue.cars.map((c) => c.name.split(' ').slice(1).join(' ') || c.name),
  ...catalogue.areas.map((a) => a.name),
]
  .filter((t, i, all) => t && t.length <= 64 && all.indexOf(t) === i)
  .slice(0, 50);

class SpeechError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'SpeechError';
    this.status = status;
    this.code = code;
  }

  /** Sarvam says the prepaid credit is finished. */
  get creditUsedUp() {
    return this.status === 402 || this.code === 'insufficient_quota_error';
  }
}

async function sarvamFetch(path, init) {
  const res = await fetch(`${config.sarvamBaseUrl}${path}`, {
    ...init,
    headers: { 'api-subscription-key': config.sarvamKey, ...(init.headers || {}) },
    signal: AbortSignal.timeout(config.sarvamTimeoutMs),
  });
  if (!res.ok) {
    let code = '';
    try {
      const body = await res.json();
      code = body?.error?.code || body?.error?.message || '';
    } catch {
      /* not JSON */
    }
    throw new SpeechError(`Sarvam answered ${res.status}${code ? ` (${code})` : ''}`, res.status, code);
  }
  return res.json();
}

/**
 * Speech to text. `wav` is a Buffer of 16 kHz mono WAV audio.
 * Returns { text, language, probability }.
 */
async function transcribe(wav) {
  const send = (withKeyterms) => {
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'caller.wav');
    form.append('model', config.sttModel);
    form.append('mode', 'transcribe');
    form.append('language_code', 'unknown'); // detect the language
    if (withKeyterms && config.sttModel.startsWith('saaras:v4')) form.append('keyterms', JSON.stringify(KEYTERMS));
    return sarvamFetch('/speech-to-text', { method: 'POST', body: form });
  };

  let data;
  try {
    data = await send(true);
  } catch (err) {
    // If the hint list is ever rejected, try once without it.
    if (err.status !== 400) throw err;
    data = await send(false);
  }
  return {
    text: String(data.transcript || '').trim(),
    language: SARVAM_LANGS[data.language_code] || null,
    probability: typeof data.language_probability === 'number' ? data.language_probability : null,
  };
}

/* ---------- text to speech, with a small cache ---------- */

const cache = new Map(); // the greeting and fixed prompts repeat across calls
const CACHE_MAX = 120;

function remember(key, value) {
  cache.set(key, value);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

/**
 * A reply split into sentences, so the first one can play while the next is
 * being made, and common sentences are reused from the cache. Splits only at
 * a full stop followed by a space, so "rated 4.6" stays whole.
 */
function splitSentences(text) {
  return String(text || '')
    .split(/(?<=[.?!।])\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/** Text to speech. Returns { mime, data } with MP3 audio. */
async function synthesize(text, lang) {
  const locale = getLanguage(lang).locale;
  const voice = voiceFor(lang);
  const key = `${voice.model}|${voice.speaker}|${locale}|${text}`;
  if (cache.has(key)) return { ...cache.get(key), cached: true };

  const data = await sarvamFetch('/text-to-speech', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: text.slice(0, 2500),
      language_code: locale,
      model: voice.model,
      speaker: voice.speaker,
      pace: 1.0, // Sarvam's recommendation for conversation
      speech_sample_rate: 24000,
      output_audio_codec: 'mp3',
      enable_preprocessing: true, // reads numbers and English words naturally
    }),
  });
  const chunks = (data.audios || []).map((b64) => Buffer.from(b64, 'base64'));
  if (!chunks.length) throw new SpeechError('Sarvam returned no audio', 502);
  const audio = { mime: 'audio/mpeg', data: Buffer.concat(chunks) };
  remember(key, audio);
  return audio;
}

module.exports = { transcribe, synthesize, splitSentences, voiceFor, SpeechError, KEYTERMS, VOICES };
