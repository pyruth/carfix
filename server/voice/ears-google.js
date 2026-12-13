'use strict';

/**
 * Ears: Google's streaming speech to text (gemini-transcribe-live-1 over the Gemini Live
 * API), for the voice socket (session.js). Same interface as ears-sarvam.js, so
 * ears-chain.js can put it in front of Sarvam.
 *
 * Checked live on 13 Dec 2026 (scripts/bench-stt.js, scripts/try-google-ears.js):
 *
 *   wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent
 *   header  x-goog-api-key: <key>
 *   UP      {"setup": {model: "models/gemini-transcribe-live-1",
 *                      generationConfig: {responseModalities: ["TEXT"]},
 *                      inputAudioTranscription: {languageCodes: [], customVocabulary: [...]},
 *                      realtimeInputConfig: {automaticActivityDetection: {silenceDurationMs}}}}
 *           {"realtimeInput": {"audio": {"data": "<base64 PCM16>", "mimeType": "audio/pcm;rate=16000"}}}
 *           {"realtimeInput": {"audioStreamEnd": true}}      flushes what the server holds
 *   DOWN    {"setupComplete": {}}
 *           {"serverContent": {}, "voiceActivity": {"type": "ACTIVITY_START" | "ACTIVITY_END", "audioOffset": "0.200s"}}
 *           {"serverContent": {"interimInputTranscription": {"text"}}}   the whole utterance so far
 *           {"serverContent": {"inputTranscription": {"text", "languageCode"}}}   the final
 *           {"serverContent": {"generationComplete": true}}
 *           {"goAway": {"timeLeft"}}   the session is about to end: open a new one
 *   A bad key closes with 1007 ("API key not valid"); an unknown model with 1008; a refused
 *   handshake answers HTTP 4xx. The server closes after about 120 s with no audio.
 *
 * Protocol gotchas found live (and handled here):
 *   - languageCode comes on the final only when languageCodes is [] (auto). With hints
 *     (e.g. ['hi-IN','en-IN']) the final has no languageCode, so we always send [].
 *   - Interims of the 2nd and later utterances on one socket often start with the tail of
 *     the previous final (" when I stop the car. Can a mechanic ..."); finals do not.
 *     The repeated words are cut off the partials (stripCarryOver).
 *   - Sometimes an utterance gets ACTIVITY_START, interims and ACTIVITY_END but never an
 *     inputTranscription (seen when the same audio was sent twice on one socket). After
 *     finalGraceMs without a final, the last interim is handed on as the final (an empty
 *     final when nothing was heard, which turn.js uses to stop holding the turn).
 *   - The final usually comes in the same tick as ACTIVITY_END, just before it. If no
 *     voiceActivity events come at all, the first interim counts as speech start and the
 *     final as speech end.
 *   - Every server message (setupComplete too) comes as a BINARY WebSocket frame holding
 *     JSON; a client that ignores binary frames never sees setupComplete.
 *   - The model can switch script mid-call: Hindi after English context came back
 *     romanised ("Gaadi garam ho rahi hai") on a reused socket, Devanagari on a fresh one.
 *
 *   createEars({ lang, onPartial, onFinal, onSpeechStart, onSpeechEnd, onError, onReady, ...settings })
 *     -> { push(pcm16Buffer), close(), provider: 'google' }, or null when there is no GEMINI_API_KEY.
 *
 * onReady() runs once, at the first setupComplete (ears-chain.js uses it for its connect
 * timeout). onError(err): err.fatal = true means these ears are gone for this call;
 * err.provider = 'google'; err.creditUsedUp = true when Google said quota or billing
 * (ears-chain.js does not pass that on as Sarvam's credit).
 *
 * Settings (all optional; the defaults are in DEFAULTS):
 *   key, url, model         GEMINI_API_KEY (config.geminiKey), the Live endpoint, CARFIX_STT_GOOGLE_MODEL
 *   silenceMs               end-of-speech silence for Google's activity detection (500)
 *   keyterms                customVocabulary (default speech.js's car models and areas, as Sarvam gets)
 *   batchMs, flushAfterMs, maxPendingMs, keepAliveMs, connectTimeoutMs, reconnectDelayMs,
 *   maxReconnects, finalGraceMs, drainMs
 *   log, logTurns           callers' words are logged only when logTurns is on
 *
 * Failures: a refusal a retry cannot fix (bad key, permission, unknown model, quota,
 * billing; HTTP 400/401/403/404/429; close 1007/1008) is fatal at once. Anything else
 * (network, 1006, 1011) is reconnected once, after reconnectDelayMs, reported as a
 * non-fatal error; the second failure is fatal. A goAway opens a new socket in the
 * background and swaps to it at setupComplete (not counted as a reconnect); the old one
 * gets audioStreamEnd and is listened to for drainMs so its last final is not lost.
 * Long silences: 100 ms of silence goes out when nothing has for keepAliveMs.
 * Nothing here throws into the caller.
 */

const WebSocket = require('ws');
const config = require('../config');
const { LANGUAGE_IDS } = require('../phrases');

const GEMINI_WS = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const BYTES_PER_MS = 32; // 16 kHz mono PCM16
const MIME = 'audio/pcm;rate=16000';

const DEFAULTS = {
  model: 'gemini-transcribe-live-1',
  silenceMs: 500,
  batchMs: 100,
  flushAfterMs: 250,
  maxPendingMs: 1000, // audio kept while a socket is opening, newest first
  keepAliveMs: 15_000, // Google closes after ~120 s with no audio
  connectTimeoutMs: 8000, // until setupComplete
  reconnectDelayMs: 250,
  maxReconnects: 1,
  finalGraceMs: 700, // after ACTIVITY_END with no final, the last interim becomes the final
  drainMs: 3000, // how long an old socket is still heard after a goAway swap
  keyterms: undefined, // undefined: speech.js's list
};
const SETTING_NAMES = Object.keys(DEFAULTS);

/** 'ta', 'ta-IN', 'hi_IN' -> ours, or null. */
function fromLanguageCode(code) {
  if (typeof code !== 'string') return null;
  const base = code.trim().toLowerCase().split(/[-_]/)[0];
  return LANGUAGE_IDS.includes(base) ? base : null;
}

/**
 * Google takes up to 1,000 terms: the short list Sarvam gets, then every car model we price
 * (catalogue and parts table) and every Bengaluru area, so similar names ("Creta", "Brezza")
 * are told apart. Live 13 Dec: with the 50-term list a Tamil "Creta" came back as "Brezza".
 */
let terms = null;
function defaultKeyterms() {
  if (terms) return terms;
  const out = new Set();
  const add = (t) => {
    const v = String(t || '').trim();
    if (v && v.length <= 40) out.add(v);
  };
  try {
    for (const t of require('../speech').KEYTERMS) add(t);
  } catch {
    /* none */
  }
  try {
    const c = require('../data/catalogue.json');
    for (const car of [...(c.cars || []), ...(c.moreCars || [])]) add(car.name);
    for (const a of c.areas || []) add(a.name);
  } catch {
    /* none */
  }
  try {
    for (const car of require('../data/parts.json').cars || []) add(car.name);
  } catch {
    /* none */
  }
  terms = [...out].slice(0, 1000);
  return terms;
}

function setupMessage(s) {
  const vocab = s.keyterms === undefined ? defaultKeyterms() : s.keyterms;
  const transcription = { languageCodes: [] }; // [] = auto, the only way the final names its language
  if (Array.isArray(vocab) && vocab.length) transcription.customVocabulary = vocab.slice(0, 1000);
  return {
    setup: {
      model: `models/${s.model}`,
      generationConfig: { responseModalities: ['TEXT'] },
      inputAudioTranscription: transcription,
      realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: Math.max(0, Math.round(s.silenceMs)) } },
    },
  };
}

const QUOTA_RE = /quota|billing|resource[_ ]exhausted|exceeded your current|insufficient|credit|prepay|payment/i;
const PERMANENT_RE = /api key|permission|not found|unauthori[sz]ed|forbidden|disabled|suspended|invalid argument|not supported/i;

/**
 * What a close or refusal means: { fatal, creditUsedUp }. Quota and billing are fatal
 * with creditUsedUp; a bad key, permission, unknown model or bad setup are fatal;
 * the rest is worth one retry.
 */
function classify({ status = null, closeCode = null, text = '' } = {}) {
  const t = String(text || '');
  const creditUsedUp = status === 402 || status === 429 || QUOTA_RE.test(t);
  const permanent = creditUsedUp || [400, 401, 403, 404].includes(status) || closeCode === 1007 || closeCode === 1008 || PERMANENT_RE.test(t);
  return { fatal: permanent, creditUsedUp };
}

const normWord = (w) => w.normalize('NFC').toLowerCase().replace(/[\p{P}\p{S}]/gu, '');

/**
 * Cut the words an interim repeats from the end of the previous final: the longest run
 * at the start of the interim that matches a run of the previous final's last words,
 * either reaching the previous final's end, or being the whole interim (it is still
 * growing). Returns the rest, trimmed.
 */
function stripCarryOver(interim, prevFinal, window = 12) {
  const text = String(interim || '').trim();
  if (!text || !prevFinal) return text;
  const prev = String(prevFinal).split(/\s+/).map(normWord).filter(Boolean).slice(-window);
  const words = text.split(/\s+/);
  const norm = words.map(normWord);
  if (!prev.length) return text;
  for (let k = Math.min(norm.length, prev.length); k >= 1; k -= 1) {
    const head = norm.slice(0, k);
    if (head.some((w) => !w)) continue;
    for (let j = 0; j + k <= prev.length; j += 1) {
      let same = true;
      for (let i = 0; i < k && same; i += 1) same = prev[j + i] === head[i];
      if (same && (j + k === prev.length || k === norm.length)) return words.slice(k).join(' ').trim();
    }
  }
  return text;
}

function createEars(opts = {}) {
  const key = opts.key !== undefined ? opts.key : config.geminiKey;
  if (!key) return null;

  const s = { ...DEFAULTS, model: config.sttGoogleModel || DEFAULTS.model };
  for (const name of SETTING_NAMES) if (opts[name] !== undefined) s[name] = opts[name];
  const url = opts.url || GEMINI_WS;
  const log = opts.log || console;
  const logTurns = opts.logTurns !== undefined ? Boolean(opts.logTurns) : config.logTurns;
  const lang = LANGUAGE_IDS.includes(opts.lang) ? opts.lang : 'en';
  const batchBytes = Math.max(2, Math.round(s.batchMs * BYTES_PER_MS) & ~1);
  const maxPendingBytes = Math.max(batchBytes, Math.round(s.maxPendingMs * BYTES_PER_MS) & ~1);
  const silenceFrame = Buffer.alloc(batchBytes);

  let ws = null; // the socket audio goes to (setupComplete seen)
  let opening = null; // a socket waiting for setupComplete
  let draining = null; // the old socket after a goAway swap, still heard for drainMs
  let readyOnce = false;
  let quiet = false;
  let dead = false;
  let reconnects = 0;
  let pending = [];
  let pendingBytes = 0;
  let lastSentAt = Date.now();
  let flushTimer = null;
  let reconnectTimer = null;
  let graceTimer = null;
  let drainTimer = null;

  // Per utterance.
  let speaking = false;
  let sawActivity = false; // voiceActivity events come on this socket
  let gotFinal = false; // a final for the current utterance
  let promoted = false; // the last utterance's interim was handed on as its final
  let lastInterim = '';
  let lastPartialSent = '';
  let prevFinal = '';

  const call = (name, fn) => (...args) => {
    if (quiet || typeof fn !== 'function') return;
    try {
      fn(...args);
    } catch (err) {
      log.warn(`[ears-google] the ${name} callback failed: ${err.message}`);
    }
  };
  const cb = {
    partial: call('onPartial', opts.onPartial),
    final: call('onFinal', opts.onFinal),
    speechStart: call('onSpeechStart', opts.onSpeechStart),
    speechEnd: call('onSpeechEnd', opts.onSpeechEnd),
    error: call('onError', opts.onError),
    ready: call('onReady', opts.onReady),
  };
  const unref = (t) => {
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };
  const isOpen = (sock = ws) => Boolean(sock) && sock.readyState === WebSocket.OPEN;
  const clean = (text) => (typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '');

  const keepAlive = unref(
    setInterval(() => {
      if (isOpen() && Date.now() - lastSentAt >= s.keepAliveMs) sendAudio(silenceFrame);
    }, Math.max(50, Math.round(s.keepAliveMs / 3))),
  );

  connect();

  /* ---------- sockets ---------- */

  function connect(renew = false) {
    reconnectTimer = null;
    if (dead) return;
    let sock;
    let refusal = null; // { status, text } from an HTTP refusal
    let ready = false;
    try {
      sock = new WebSocket(url, { headers: { 'x-goog-api-key': key }, perMessageDeflate: false, handshakeTimeout: s.connectTimeoutMs });
    } catch (err) {
      return onClosed({ closeCode: 0, text: err.message, renew });
    }
    opening = sock;
    const setupTimer = unref(
      setTimeout(() => {
        if (ready || sock !== opening) return;
        refusal = refusal || { text: `no setupComplete within ${s.connectTimeoutMs} ms` };
        try {
          sock.terminate();
        } catch {
          /* gone */
        }
      }, s.connectTimeoutMs),
    );
    sock.on('open', () => {
      try {
        sock.send(JSON.stringify(setupMessage(s)));
      } catch (err) {
        log.warn(`[ears-google] setup failed to send: ${err.message}`);
      }
    });
    sock.on('unexpected-response', (req, res) => {
      let body = '';
      res.on('data', (c) => {
        if (body.length < 2000) body += c;
      });
      res.on('end', () => {
        refusal = { status: res.statusCode, text: body.replace(/key=[^&\s"]+/g, 'key=…').slice(0, 300) };
        try {
          sock.terminate();
        } catch {
          /* gone */
        }
      });
    });
    sock.on('message', (data) => {
      // Google sends its JSON in binary frames: parse both kinds.
      let msg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.setupComplete && !ready) {
        ready = true;
        clearTimeout(setupTimer);
        if (sock !== opening || dead) return closeQuietly(sock);
        opening = null;
        const old = ws;
        ws = sock;
        newSocketState();
        if (old && renew) startDrain(old);
        lastSentAt = Date.now();
        sendBatches();
        armFlush();
        if (!readyOnce) {
          readyOnce = true;
          cb.ready();
        }
        return;
      }
      if (sock === ws || sock === draining) onMessage(msg, sock);
    });
    sock.on('error', (err) => {
      const m = /Unexpected server response: (\d{3})/.exec((err && err.message) || '');
      if (m && !refusal) refusal = { status: Number(m[1]), text: '' };
    });
    sock.on('close', (code, reason) => {
      clearTimeout(setupTimer);
      const text = String(reason || '');
      if (sock === draining) {
        draining = null;
        return;
      }
      if (sock === opening) {
        opening = null;
        // A failed renewal keeps the old socket; it is still good until Google closes it.
        if (renew && isOpen()) {
          log.warn(`[ears-google] the new session did not open (${code}); keeping the old one`);
          return;
        }
        return onClosed({ closeCode: code, status: refusal && refusal.status, text: (refusal && refusal.text) || text, renew });
      }
      if (sock === ws) {
        ws = null;
        return onClosed({ closeCode: code, text });
      }
    });
    return null;
  }

  function newSocketState() {
    sawActivity = false;
    prevFinal = '';
    lastInterim = '';
    lastPartialSent = '';
  }

  function startDrain(old) {
    if (draining) closeQuietly(draining);
    draining = old;
    try {
      if (isOpen(old)) old.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
    } catch {
      /* gone */
    }
    clearTimeout(drainTimer);
    drainTimer = unref(
      setTimeout(() => {
        if (draining === old) {
          draining = null;
          closeQuietly(old);
        }
      }, s.drainMs),
    );
  }

  function closeQuietly(sock) {
    try {
      if (sock.readyState === WebSocket.OPEN) sock.close(1000, 'done');
      else sock.terminate();
    } catch {
      /* gone */
    }
  }

  function onMessage(msg, sock) {
    if (msg.goAway) {
      if (sock === ws && !opening && !dead) {
        log.info('[ears-google] goAway: opening a new session');
        connect(true);
      }
      return;
    }
    if (msg.error) {
      const text = String((msg.error && (msg.error.message || msg.error.status)) || 'error');
      const { fatal, creditUsedUp } = classify({ status: Number(msg.error.code) || null, text });
      if (fatal) return fail(makeError(text, { creditUsedUp, code: creditUsedUp ? 'quota' : 'refused' }));
      return cb.error(makeError(text, { fatal: false, code: 'google_error' }));
    }
    const va = msg.voiceActivity;
    if (va && va.type) {
      if (sock !== ws) return; // speech on the draining socket is not new speech
      sawActivity = true;
      if (va.type === 'ACTIVITY_START') return onActivityStart();
      if (va.type === 'ACTIVITY_END') return onActivityEnd();
    }
    const sc = msg.serverContent;
    if (!sc) return;
    if (sc.interimInputTranscription && sock === ws) onInterim(sc.interimInputTranscription.text);
    if (sc.inputTranscription) onFinalText(sc.inputTranscription.text, sc.inputTranscription.languageCode);
  }

  function onActivityStart() {
    clearTimeout(graceTimer);
    graceTimer = null;
    gotFinal = false;
    promoted = false;
    lastInterim = '';
    lastPartialSent = '';
    if (speaking) return;
    speaking = true;
    cb.speechStart();
  }

  function onActivityEnd() {
    if (speaking) {
      speaking = false;
      cb.speechEnd();
    }
    if (gotFinal) return;
    clearTimeout(graceTimer);
    graceTimer = unref(
      setTimeout(() => {
        graceTimer = null;
        if (gotFinal || dead) return;
        promoted = true;
        deliverFinal(lastInterim, null);
      }, s.finalGraceMs),
    );
  }

  function onInterim(raw) {
    const text = stripCarryOver(clean(raw), prevFinal);
    if (!text) return;
    if (!speaking && !sawActivity) {
      speaking = true;
      gotFinal = false;
      promoted = false;
      cb.speechStart();
    }
    lastInterim = text;
    if (text === lastPartialSent) return; // Google repeats interims
    lastPartialSent = text;
    cb.partial({ text, lang });
  }

  function onFinalText(raw, languageCode) {
    if (promoted && !speaking) {
      promoted = false; // its interim already went out as the final
      prevFinal = clean(raw) || prevFinal;
      return;
    }
    clearTimeout(graceTimer);
    graceTimer = null;
    deliverFinal(clean(raw), languageCode);
    if (!sawActivity && speaking) {
      speaking = false;
      cb.speechEnd();
    }
  }

  function deliverFinal(text, languageCode) {
    gotFinal = true;
    if (text) prevFinal = text;
    lastInterim = '';
    lastPartialSent = '';
    const heard = fromLanguageCode(languageCode) || lang;
    if (logTurns && text) log.info(`[ears-google] final (${heard}): ${text}`);
    cb.final({ text, lang: heard });
  }

  function makeError(text, { fatal = true, creditUsedUp = false, code = 'closed', closeCode = null, status = null } = {}) {
    const err = new Error(`Google speech to text: ${String(text || code).slice(0, 160)}`);
    err.code = code;
    err.provider = 'google';
    err.fatal = fatal;
    err.creditUsedUp = creditUsedUp;
    err.closeCode = closeCode;
    err.status = status;
    return err;
  }

  function onClosed({ closeCode = null, status = null, text = '' }) {
    clearTimeout(flushTimer);
    clearTimeout(graceTimer);
    graceTimer = null;
    if (dead) return;
    if (speaking) {
      speaking = false;
      cb.speechEnd();
    }
    const { fatal, creditUsedUp } = classify({ status, closeCode, text });
    const detail = `${status ? `HTTP ${status}` : `close ${closeCode}`}${text ? ` ${text.slice(0, 120)}` : ''}`;
    if (fatal || reconnects >= s.maxReconnects) {
      return fail(makeError(detail, { creditUsedUp, code: creditUsedUp ? 'quota' : fatal ? 'refused' : 'closed', closeCode, status }));
    }
    reconnects += 1;
    log.warn(`[ears-google] closed (${detail.slice(0, 80)}); reconnecting once`);
    cb.error(makeError('reconnected; a few words may be lost', { fatal: false, code: 'reconnecting', closeCode, status }));
    reconnectTimer = unref(setTimeout(() => connect(false), s.reconnectDelayMs));
    return null;
  }

  function fail(err) {
    if (dead) return;
    dead = true;
    stopTimers();
    log.warn(`[ears-google] speech to text is gone for this call (${err.closeCode ?? '-'}, ${err.code}${err.creditUsedUp ? ', quota or billing' : ''})`);
    err.fatal = true;
    cb.error(err);
    quiet = true;
    closeAll();
  }

  /* ---------- audio out ---------- */

  function sendAudio(bytes) {
    if (!isOpen()) return;
    try {
      ws.send(JSON.stringify({ realtimeInput: { audio: { data: bytes.toString('base64'), mimeType: MIME } } }));
      lastSentAt = Date.now();
    } catch (err) {
      log.warn(`[ears-google] sending failed: ${err.message}`);
    }
  }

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
      if (buf.length % 2) buf = buf.subarray(0, buf.length - 1);
      pending.push(Buffer.from(buf));
      pendingBytes += buf.length;
      if (!isOpen()) return trimPending();
      sendBatches();
      armFlush();
    } catch (err) {
      log.warn(`[ears-google] push failed: ${err.message}`);
    }
  }

  /* ---------- ending ---------- */

  function stopTimers() {
    clearInterval(keepAlive);
    clearTimeout(flushTimer);
    clearTimeout(reconnectTimer);
    clearTimeout(graceTimer);
    clearTimeout(drainTimer);
    flushTimer = reconnectTimer = graceTimer = drainTimer = null;
  }

  function closeAll() {
    pending = [];
    pendingBytes = 0;
    for (const sock of [ws, opening, draining]) {
      if (!sock) continue;
      try {
        if (sock.readyState === WebSocket.OPEN) {
          if (sock === ws) sock.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
          sock.close(1000, 'done');
        } else if (sock.readyState === WebSocket.CONNECTING) {
          sock.terminate();
        }
      } catch (err) {
        log.warn(`[ears-google] closing failed: ${err.message}`);
      }
    }
    ws = opening = draining = null;
  }

  function close() {
    try {
      if (quiet && dead) return;
      quiet = true;
      dead = true;
      stopTimers();
      closeAll();
    } catch (err) {
      log.warn(`[ears-google] close failed: ${err.message}`);
    }
  }

  return { push, close, provider: 'google' };
}

module.exports = { createEars, setupMessage, classify, stripCarryOver, fromLanguageCode, DEFAULTS, GEMINI_WS };
