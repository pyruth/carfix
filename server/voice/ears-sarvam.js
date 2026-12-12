'use strict';

/**
 * Ears: Sarvam's realtime speech to text, for the voice socket (session.js).
 *
 * Checked against Sarvam's docs on 12 Dec 2026:
 *   https://docs.sarvam.ai/api-reference/speech-to-text/transcribe/realtime/ws      (message schemas)
 *   https://docs.sarvam.ai/api/api-guides-tutorials/speech-to-text/realtime-streaming (guide, limits)
 *
 *   wss://api.sarvam.ai/speech-to-text-realtime/ws?language_code=auto&model=saaras:v4&…
 *   header  api-subscription-key: <key>
 *   UP      {"event":"audio_input","audio":"<base64 PCM16>"}   about 100 ms each, at most 500 ms
 *           {"event":"ping"}   {"event":"end"}
 *   DOWN    {"event":"session.begin", request_id, config}
 *           {"event":"vad.speech_start" | "vad.speech_end", utterance_idx}
 *           {"event":"transcript.partial", utterance_idx, text, language?}       plain transcription
 *           {"event":"transcript.final", utterance_idx, text, language?, language_confidence?}
 *           {"event":"pong"}   {"event":"session.end", …}   {"event":"config.updated", applied}
 *           {"event":"error", code, message, is_fatal, status_code?}
 *   `language` comes only with language_code=auto. The socket closes after 60 s without
 *   audio (1008, inactivity_timeout); 1003 is a bad key, rate limit or quota; 1011 is
 *   Sarvam's own failure; 4000 is a bad parameter.
 *
 *   createEars({ lang, onPartial, onFinal, onSpeechStart, onSpeechEnd, onError, ...settings })
 *     -> { push(pcm16Buffer), close() }, or null when no Sarvam key is configured.
 *
 * push() takes 16 kHz mono PCM16 (little-endian) in frames of 20 to 100 ms; they go out
 * to Sarvam in batches of about 100 ms. onPartial and onFinal get { text, lang }, where
 * lang is the language Sarvam heard (en, hi, kn, ta, te) or, when it says nothing or
 * names another language, the caller's. onError(err): err.fatal = true means the ears
 * are gone for this call.
 *
 * Settings (all optional; the defaults are in DEFAULTS):
 *   key, url                the Sarvam key and endpoint (default: config, and the base URL's realtime path)
 *   model, mode, streamType saaras:v4, transcribe (like speech.js; 'codemix' gives code-mixed finals), balanced
 *   detectLanguage          true: language_code=auto, as speech.js asks for 'unknown';
 *                           false: the caller's own locale (en-IN, hi-IN, …)
 *   silenceMs               Sarvam's end-of-speech silence (its default is 1000 ms; turn.js merges pieces later)
 *   keyterms                words to expect (default speech.js's car models and areas, on saaras:v4)
 *   batchMs, flushAfterMs, maxPendingMs, keepAliveMs, connectTimeoutMs, reconnectDelayMs, maxReconnects
 *   log, logTurns           logging; callers' words are logged only when logTurns (config.logTurns) is on
 *
 * Failures: an unexpected close is reconnected once, after reconnectDelayMs, with no
 * replay (audio sent to the old socket and the half-filled batch are dropped; frames
 * that arrive while reconnecting are sent to the new one). The caller hears about it as
 * a non-fatal error. A second failure, or a rejection a retry cannot fix (bad key, bad
 * model or parameter, credit used up), is reported once as fatal. When the credit or
 * quota has run out (HTTP 402 or Sarvam's insufficient_quota_error, the test speech.js
 * uses) that fatal error has err.creditUsedUp === true, and the session marks the day's
 * budget from it; any other error has creditUsedUp false. If the keyterms are refused before
 * the session starts, it tries once more without them, as speech.js does. Nothing here
 * throws into the caller.
 */

const WebSocket = require('ws');
const config = require('../config');
const { LANGUAGE_IDS, getLanguage } = require('../phrases');

const BYTES_PER_MS = 32; // 16,000 samples a second, 2 bytes each
const PATH = '/speech-to-text-realtime/ws';
const REALTIME_MODELS = ['saaras:v4', 'saaras:v3-realtime'];
// Rejections that a second try cannot fix.
const PERMANENT_CODES = new Set(['invalid_subscription_key', 'invalid_model', 'invalid_request']);

const DEFAULTS = {
  model: REALTIME_MODELS.includes(config.sttModel) ? config.sttModel : 'saaras:v4',
  mode: 'transcribe',
  streamType: 'balanced',
  detectLanguage: true,
  silenceMs: 500,
  batchMs: 100,
  flushAfterMs: 250, // a half-filled batch goes out when no audio has come for this long
  maxPendingMs: 1000, // audio kept while the socket is opening, newest first
  keepAliveMs: 20_000, // a ping when nothing has gone out for half of this; Sarvam closes after 60 s
  connectTimeoutMs: 8000,
  reconnectDelayMs: 250,
  maxReconnects: 1,
  keyterms: undefined, // undefined: speech.js's list
};

const SETTING_NAMES = Object.keys(DEFAULTS);

/** en -> en-IN, the way speech.js names languages for Sarvam. */
const toLocale = (lang) => getLanguage(lang).locale;

/** hi-IN -> hi; null for a language CarFix does not speak. */
function fromLocale(code) {
  if (typeof code !== 'string') return null;
  const base = code.trim().toLowerCase().split(/[-_]/)[0];
  return LANGUAGE_IDS.includes(base) ? base : null;
}

function defaultKeyterms() {
  try {
    return require('../speech').KEYTERMS;
  } catch {
    return [];
  }
}

/** The handshake URL for these settings. */
function buildUrl(settings, lang, withKeyterms = true) {
  const s = { ...DEFAULTS, ...settings };
  const url = new URL(s.url || `${config.sarvamBaseUrl.replace(/^http/i, 'ws')}${PATH}`);
  const q = url.searchParams;
  q.set('language_code', s.detectLanguage ? 'auto' : toLocale(lang));
  q.set('model', s.model);
  q.set('mode', s.mode);
  q.set('stream_type', s.streamType);
  q.set('encoding', 'linear16');
  q.set('sample_rate', '16000');
  q.set('silence_duration_ms', String(Math.max(0, Math.round(s.silenceMs))));
  const terms = s.keyterms === undefined ? defaultKeyterms() : s.keyterms;
  if (withKeyterms && s.model.startsWith('saaras:v4') && Array.isArray(terms) && terms.length) {
    q.set('keyterms', JSON.stringify(terms.slice(0, 50)));
  }
  return url.toString();
}

function sarvamError(msg) {
  const err = new Error(`Sarvam speech to text: ${String(msg.code || 'error').slice(0, 64)}`);
  err.code = String(msg.code || 'error').slice(0, 64);
  err.status = Number.isInteger(msg.status_code) ? msg.status_code : null;
  err.sarvamFatal = Boolean(msg.is_fatal);
  return err;
}

// The code Sarvam's REST API gives when the prepaid credit is finished (see speech.js).
const QUOTA_CODE = 'insufficient_quota_error';

/**
 * The same test as speech.js's SpeechError.creditUsedUp: HTTP 402, or Sarvam's
 * insufficient_quota_error code, here also when it is the close reason. The realtime
 * docs (12 Dec 2026) close a finished quota and a rate limit alike with 1003, so 1003
 * alone is NOT taken as used-up credit: a burst of calls must not switch speech off
 * for the day.
 */
function isCreditUsedUp(err, closeReason = '') {
  return err.status === 402 || err.code === QUOTA_CODE || String(closeReason).includes(QUOTA_CODE);
}

function createEars(opts = {}) {
  const key = opts.key !== undefined ? opts.key : config.sarvamKey;
  if (!key) return null;

  const s = { ...DEFAULTS };
  for (const name of SETTING_NAMES) if (opts[name] !== undefined) s[name] = opts[name];
  s.url = opts.url;
  const log = opts.log || console;
  const logTurns = opts.logTurns !== undefined ? Boolean(opts.logTurns) : config.logTurns;
  const lang = LANGUAGE_IDS.includes(opts.lang) ? opts.lang : 'en';
  const batchBytes = Math.max(2, Math.round(s.batchMs * BYTES_PER_MS) & ~1);
  const maxPendingBytes = Math.max(batchBytes, Math.round(s.maxPendingMs * BYTES_PER_MS) & ~1);

  let ws = null;
  let began = false; // session.begin seen on this socket
  let lastError = null; // the last fatal error Sarvam sent before closing
  let speaking = false;
  let quiet = false; // no more callbacks: closed, or the fatal error was reported
  let dead = false; // nothing more is sent or opened
  let reconnects = 0;
  let withKeyterms = true;
  let pending = [];
  let pendingBytes = 0;
  let lastSentAt = Date.now();
  let flushTimer = null;
  let reconnectTimer = null;
  let killTimer = null;

  const call = (name, fn) => (...args) => {
    if (quiet || typeof fn !== 'function') return;
    try {
      fn(...args);
    } catch (err) {
      log.warn(`[ears] the ${name} callback failed: ${err.message}`);
    }
  };
  const cb = {
    partial: call('onPartial', opts.onPartial),
    final: call('onFinal', opts.onFinal),
    speechStart: call('onSpeechStart', opts.onSpeechStart),
    speechEnd: call('onSpeechEnd', opts.onSpeechEnd),
    error: call('onError', opts.onError),
  };

  const unref = (t) => {
    if (t && typeof t.unref === 'function') t.unref(); // timers never hold the process open
    return t;
  };
  const isOpen = () => Boolean(ws) && ws.readyState === WebSocket.OPEN;
  const heardLang = (code) => fromLocale(code) || lang;
  const clean = (text) => (typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '');

  const keepAlive = unref(
    setInterval(() => {
      if (!isOpen() || Date.now() - lastSentAt < s.keepAliveMs / 2) return;
      send({ event: 'ping' });
    }, s.keepAliveMs),
  );

  connect();

  /* ---------- the socket ---------- */

  function connect() {
    reconnectTimer = null;
    if (dead) return;
    began = false;
    lastError = null;
    let sock;
    try {
      sock = new WebSocket(buildUrl(s, lang, withKeyterms), {
        headers: { 'api-subscription-key': key },
        handshakeTimeout: s.connectTimeoutMs,
        perMessageDeflate: false,
      });
    } catch (err) {
      ws = null;
      return onClosed(0, err.message);
    }
    ws = sock;
    sock.on('open', () => {
      if (sock !== ws) return;
      lastSentAt = Date.now();
      sendBatches();
      armFlush();
    });
    sock.on('message', (data, isBinary) => {
      if (sock === ws && !isBinary) onMessage(data);
    });
    sock.on('error', (err) => {
      if (sock !== ws) return;
      // A refused handshake: "Unexpected server response: 403".
      const m = /Unexpected server response: (\d{3})/.exec(err.message || '');
      if (m && !lastError) lastError = Object.assign(new Error(`Sarvam refused the connection (${m[1]})`), { code: 'handshake_refused', status: Number(m[1]) });
    });
    sock.on('close', (code, reason) => {
      if (sock !== ws) return;
      ws = null;
      onClosed(code, String(reason || ''));
    });
  }

  function onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    switch (msg.event) {
      case 'session.begin':
        began = true;
        return;
      case 'vad.speech_start':
        speaking = true;
        return cb.speechStart();
      case 'vad.speech_end':
        speaking = false;
        return cb.speechEnd();
      case 'transcript.partial': {
        const text = clean(msg.text);
        if (text) cb.partial({ text, lang: heardLang(msg.language) });
        return;
      }
      case 'transcript.final': {
        // An empty final still matters: turn.js uses it to stop holding a turn open.
        const text = clean(msg.text);
        const heard = heardLang(msg.language);
        if (logTurns && text) log.info(`[ears] final (${heard}): ${text}`);
        return cb.final({ text, lang: heard });
      }
      case 'error': {
        const err = sarvamError(msg);
        if (!msg.is_fatal && !isCreditUsedUp(err)) {
          log.warn(`[ears] Sarvam reported ${err.code}`);
          return cb.error(err); // non-fatal, e.g. chunk_too_large: the session goes on
        }
        lastError = err;
        // Sarvam closes after a fatal error; if it does not, end the socket ourselves.
        const sock = ws;
        clearTimeout(killTimer);
        killTimer = unref(setTimeout(() => sock && sock === ws && sock.terminate(), 1000));
        return;
      }
      default:
        return; // pong, session.end, config.updated, and anything new
    }
  }

  function onClosed(code, reason) {
    clearTimeout(flushTimer);
    clearTimeout(killTimer);
    dropPending(); // replay nothing
    if (dead) return;
    if (speaking) {
      speaking = false;
      cb.speechEnd(); // the voice that was being heard will not get its end now
    }
    const err = lastError || Object.assign(new Error(`Sarvam closed the connection (${code}${reason ? ` ${reason.slice(0, 60)}` : ''})`), { code: 'closed' });
    err.closeCode = code;
    // No credit left: a retry cannot help, and the session marks the day's budget from this flag.
    err.creditUsedUp = isCreditUsedUp(err, reason);
    if (err.creditUsedUp) return fail(err);
    const refused = !began && (code === 4000 || err.status === 400 || err.code === 'invalid_request');
    const sentKeyterms = withKeyterms && buildUrl(s, lang, true) !== buildUrl(s, lang, false);
    if (refused && sentKeyterms) {
      withKeyterms = false; // speech.js does the same when the hint list is refused
      log.warn('[ears] Sarvam refused the keyterms; connecting again without them');
      return connect();
    }
    const permanent = PERMANENT_CODES.has(err.code) || code === 4000 || err.status === 401 || err.status === 403;
    if (permanent || reconnects >= s.maxReconnects) return fail(err);
    reconnects += 1;
    log.warn(`[ears] Sarvam closed (${code}, ${err.code}); reconnecting once`);
    const passing = Object.assign(new Error('Speech to text reconnected; a few words may be lost'), { code: 'reconnecting', closeCode: code, fatal: false });
    cb.error(passing);
    reconnectTimer = unref(setTimeout(connect, s.reconnectDelayMs));
    return null;
  }

  function fail(err) {
    if (dead) return;
    dead = true;
    stopTimers();
    log.warn(`[ears] speech to text is gone for this call (${err.closeCode ?? '-'}, ${err.code}${err.creditUsedUp ? ', credit used up' : ''})`);
    err.fatal = true;
    cb.error(err);
    quiet = true;
    closeSocket(4000);
  }

  /* ---------- audio out ---------- */

  function send(msg) {
    if (!isOpen()) return false;
    try {
      ws.send(JSON.stringify(msg));
      lastSentAt = Date.now();
      return true;
    } catch (err) {
      log.warn(`[ears] sending failed: ${err.message}`);
      return false;
    }
  }

  /** Take exactly n bytes from the front of the pending audio. */
  function take(n) {
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const head = pending[0];
      const need = n - off;
      if (head.length <= need) {
        head.copy(out, off);
        off += head.length;
        pending.shift();
      } else {
        head.copy(out, off, 0, need);
        pending[0] = head.subarray(need);
        off += need;
      }
    }
    pendingBytes -= n;
    return out;
  }

  function sendAudio(bytes) {
    send({ event: 'audio_input', audio: bytes.toString('base64') });
  }

  function sendBatches() {
    while (isOpen() && pendingBytes >= batchBytes) sendAudio(take(batchBytes));
  }

  function armFlush() {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (!pendingBytes) return;
    flushTimer = unref(
      setTimeout(() => {
        flushTimer = null;
        if (isOpen() && pendingBytes) sendAudio(take(pendingBytes));
      }, s.flushAfterMs),
    );
  }

  function dropPending() {
    pending = [];
    pendingBytes = 0;
  }

  /** While the socket is opening, keep only the newest audio. */
  function trimPending() {
    while (pendingBytes > maxPendingBytes) {
      const extra = pendingBytes - maxPendingBytes;
      const head = pending[0];
      if (head.length <= extra) {
        pending.shift();
        pendingBytes -= head.length;
      } else {
        pending[0] = head.subarray(extra);
        pendingBytes -= extra;
      }
    }
  }

  function asBuffer(pcm) {
    if (Buffer.isBuffer(pcm)) return pcm;
    if (ArrayBuffer.isView(pcm)) return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    if (pcm instanceof ArrayBuffer) return Buffer.from(pcm);
    return null;
  }

  function push(pcm) {
    try {
      if (dead) return;
      let buf = asBuffer(pcm);
      if (!buf || buf.length < 2) return;
      if (buf.length % 2) buf = buf.subarray(0, buf.length - 1); // whole samples only
      pending.push(Buffer.from(buf)); // a copy: the caller may reuse its buffer
      pendingBytes += buf.length;
      if (!isOpen()) return trimPending();
      sendBatches();
      armFlush();
    } catch (err) {
      log.warn(`[ears] push failed: ${err.message}`);
    }
  }

  /* ---------- ending ---------- */

  function stopTimers() {
    clearInterval(keepAlive);
    clearTimeout(flushTimer);
    clearTimeout(reconnectTimer);
    clearTimeout(killTimer);
    flushTimer = reconnectTimer = killTimer = null;
  }

  function closeSocket(code) {
    const sock = ws;
    ws = null;
    dropPending();
    if (!sock) return;
    try {
      if (sock.readyState === WebSocket.OPEN) {
        sock.send(JSON.stringify({ event: 'end' }));
        sock.close(code, 'done');
      } else if (sock.readyState === WebSocket.CONNECTING) {
        sock.terminate();
      }
    } catch (err) {
      log.warn(`[ears] closing failed: ${err.message}`);
    }
  }

  function close() {
    try {
      if (quiet && dead && !ws) return;
      quiet = true;
      dead = true;
      stopTimers();
      closeSocket(1000);
    } catch (err) {
      log.warn(`[ears] close failed: ${err.message}`);
    }
  }

  return { push, close };
}

module.exports = { createEars, buildUrl, toLocale, fromLocale, isCreditUsedUp, DEFAULTS, PATH };
