'use strict';

/**
 * One Gemini Live session for one call: Gemini hears the caller and speaks back.
 * It decides nothing itself: every price, time, booking, handoff and ending comes
 * from our tools (lane-tools.js), which hybrid-conductor.js runs when Gemini asks.
 *
 *   const lane = createGeminiLane({ lang, systemInstruction, tools, on: { … } });
 *   await lane.ready              resolves once Gemini said setupComplete; rejects if it never does
 *   lane.push(pcm16k)             the caller's microphone, PCM16 mono 16 kHz
 *   lane.sendText(text, { turnComplete = true })
 *                                 a typed turn, or a note to the model ("[the caller is quiet]");
 *                                 turnComplete false only adds it to the conversation (no reply now)
 *   lane.respond(id, name, obj)   the result of a tool call Gemini asked for
 *   lane.close()                  the end; no callback runs after it
 *
 * Callbacks (all optional), on:
 *   audio(pcm16k)          reply audio, already resampled from Gemini's 24 kHz to 16 kHz
 *   heard({ text })        a piece of the caller's words (input transcription)
 *   said({ text })         a piece of the agent's words (output transcription)
 *   interrupted()          Gemini heard the caller talk over it: drop queued reply audio now
 *   turnComplete()         Gemini finished its turn
 *   toolCalls([{ id, name, args }])
 *   error(err)             the session is gone for good (err.code says why)
 *   resumed()              a goAway or dropped socket was bridged with session resumption
 *
 * Settings (env, read when a lane starts):
 *   GEMINI_API_KEY                 the key; never logged
 *   GEMINI_LIVE_MODEL              default gemini-4-live
 *   CARFIX_GEMINI_START_SENS       start-of-speech sensitivity, LOW (default) or HIGH: LOW lets
 *                                  less background noise count as the caller talking
 *   CARFIX_GEMINI_END_SENS         end-of-speech sensitivity, LOW (default) or HIGH
 *   CARFIX_GEMINI_SILENCE_MS       end-of-speech silence, default 500
 *   CARFIX_GEMINI_PREFIX_MS        prefixPaddingMs: how long speech must last before its start is
 *                                  committed, default 300 (a shorter burst, such as a click or the
 *                                  tail of our own voice, does not count as the caller talking)
 *   CARFIX_GEMINI_VOICE_EN|HI|TA   a prebuilt voice per language (defaults below)
 *
 * Session resumption is on: Gemini sends a new handle every so often. A goAway
 * (the ~10-minute connection limit) or a socket that drops opens a new socket with
 * the latest handle, once per drop; with no handle, or if that fails, error() runs
 * and the conductor goes on with the cascade. Context window compression is on, so
 * a long call is not cut at 15 minutes.
 */

const WebSocket = require('ws');

const GEMINI_WS = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const SETUP_TIMEOUT_MS = 8000;
const IN_RATE = 16000;
const OUT_RATE = 24000;

// Picked from GET /v1beta/voices?type=prebuilt (bench/gemini-live-2026-12-13.json): one
// Indian voice per language we take on this lane. languageCode keeps the accent Indian.
const VOICES = {
  en: { voice: 'en-in-csagent-2', languageCode: 'en-IN' },
  hi: { voice: 'hi-in-assistant-2', languageCode: 'hi-IN' },
  // Tamil: Google's default Gemini voice (Ruthran, 13 Dec: it sounded best in the benchmark,
  // which sent no speechConfig at all). 'default' = no voice and no language settings.
  ta: { voice: 'default', languageCode: 'ta-IN' },
};
const LANE_LANGS = Object.keys(VOICES);

function settingsFrom(env = process.env) {
  const sens = (v, kind, fallback) => {
    const s = String(v || fallback).trim().toUpperCase();
    return `${kind}_SENSITIVITY_${s === 'HIGH' ? 'HIGH' : 'LOW'}`;
  };
  const num = (v, fallback, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : fallback;
  };
  return {
    apiKey: env.GEMINI_API_KEY || '',
    model: String(env.GEMINI_LIVE_MODEL || 'gemini-4-live').trim(),
    startSensitivity: sens(env.CARFIX_GEMINI_START_SENS, 'START', 'LOW'),
    endSensitivity: sens(env.CARFIX_GEMINI_END_SENS, 'END', 'LOW'),
    silenceMs: num(env.CARFIX_GEMINI_SILENCE_MS, 500, 100, 3000),
    prefixMs: num(env.CARFIX_GEMINI_PREFIX_MS, 300, 0, 2000),
    voices: {
      en: env.CARFIX_GEMINI_VOICE_EN || VOICES.en.voice,
      hi: env.CARFIX_GEMINI_VOICE_HI || VOICES.hi.voice,
      ta: env.CARFIX_GEMINI_VOICE_TA || VOICES.ta.voice,
    },
  };
}

/** The setup message. `handle` resumes an earlier session. */
function setupMessage({ settings, lang, systemInstruction, tools, handle = null, voice = true }) {
  const v = VOICES[lang] || VOICES.en;
  const name = settings.voices[lang] || v.voice;
  // 'default': Google's own voice, set up exactly as in the benchmark (no speechConfig).
  const speechConfig = name === 'default' ? null : { languageCode: v.languageCode };
  if (speechConfig && voice) speechConfig.voiceConfig = { prebuiltVoiceConfig: { voiceName: name } };
  return {
    setup: {
      model: `models/${settings.model}`,
      generationConfig: speechConfig ? { responseModalities: ['AUDIO'], speechConfig } : { responseModalities: ['AUDIO'] },
      systemInstruction: { parts: [{ text: systemInstruction }] },
      tools: [{ functionDeclarations: tools.map((t) => ({ ...t, behavior: 'BLOCKING' })) }],
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      realtimeInputConfig: {
        automaticActivityDetection: {
          disabled: false,
          startOfSpeechSensitivity: settings.startSensitivity,
          endOfSpeechSensitivity: settings.endSensitivity,
          prefixPaddingMs: settings.prefixMs,
          silenceDurationMs: settings.silenceMs,
        },
      },
      sessionResumption: handle ? { handle } : {},
      contextWindowCompression: { slidingWindow: {} },
    },
  };
}

/**
 * 24 kHz PCM16 to 16 kHz PCM16, chunk by chunk, by linear interpolation. The position
 * carries over between chunks, so the joins are seamless. (No low-pass first: Gemini's
 * voice has little above 8 kHz, and this is a phone call.)
 */
function createResampler(from = OUT_RATE, to = IN_RATE) {
  const step = from / to;
  let pos = 0; // the next output sample, in input samples from the start of the next chunk
  let prev = 0; // the last input sample of the chunk before (index -1)
  let odd = null; // a byte left over from a chunk of odd length
  return function resample(chunk) {
    let buf = odd ? Buffer.concat([odd, chunk]) : chunk;
    odd = null;
    if (buf.length % 2) {
      odd = buf.subarray(buf.length - 1);
      buf = buf.subarray(0, buf.length - 1);
    }
    const n = buf.length >> 1;
    if (!n) return Buffer.alloc(0);
    const at = (i) => (i < 0 ? prev : buf.readInt16LE(i * 2));
    const out = [];
    while (pos <= n - 1) {
      const i = Math.floor(pos);
      const f = pos - i;
      const a = at(i);
      const b = i + 1 <= n - 1 ? at(i + 1) : a;
      if (i + 1 > n - 1 && f > 0) break; // needs the next chunk's first sample
      out.push(Math.max(-32768, Math.min(32767, Math.round(a + (b - a) * f))));
      pos += step;
    }
    prev = at(n - 1);
    pos -= n;
    const res = Buffer.alloc(out.length * 2);
    for (let k = 0; k < out.length; k++) res.writeInt16LE(out[k], k * 2);
    return res;
  };
}

function createGeminiLane({
  lang = 'en',
  systemInstruction,
  tools = [],
  on = {},
  env = process.env,
  url = GEMINI_WS,
  WebSocketImpl = WebSocket,
  setupTimeoutMs = SETUP_TIMEOUT_MS,
  log = console,
} = {}) {
  const settings = settingsFrom(env);
  const call = (name, ...args) => {
    if (closed || typeof on[name] !== 'function') return undefined;
    try {
      return on[name](...args);
    } catch (err) {
      log.error(`[gemini] on.${name} failed: ${err.stack || err}`);
      return undefined;
    }
  };
  let ws = null;
  let closed = false;
  let handle = null; // the latest session resumption handle
  let resuming = false;
  let withVoice = true; // false after the voice name was refused once
  const resample = createResampler();
  const stats = { framesIn: 0, bytesOut: 0, toolCalls: 0, resumes: 0, model: settings.model };

  function fail(code, detail) {
    if (closed) return;
    const err = new Error(`gemini ${code}${detail ? `: ${detail}` : ''}`);
    err.code = code;
    call('error', err);
    close();
  }

  /** Open a socket and send setup; resolves at setupComplete. */
  function open(resumeHandle) {
    return new Promise((resolve, reject) => {
      if (!settings.apiKey) return reject(Object.assign(new Error('no GEMINI_API_KEY'), { code: 'no_key' }));
      let ready = false;
      const sock = new WebSocketImpl(url, { headers: { 'x-goog-api-key': settings.apiKey }, perMessageDeflate: false });
      const timer = setTimeout(() => {
        if (ready) return;
        try {
          sock.terminate ? sock.terminate() : sock.close();
        } catch {
          /* gone */
        }
        reject(Object.assign(new Error(`no setupComplete within ${setupTimeoutMs} ms`), { code: 'setup_timeout' }));
      }, setupTimeoutMs);
      sock.on('open', () => sock.send(JSON.stringify(setupMessage({ settings, lang, systemInstruction, tools, handle: resumeHandle, voice: withVoice }))));
      sock.on('message', (data) => {
        let msg;
        try {
          msg = JSON.parse(String(data));
        } catch {
          return;
        }
        if (msg.setupComplete && !ready) {
          ready = true;
          clearTimeout(timer);
          if (closed) sock.close(1000); // the call ended while this was connecting
          else ws = sock; // from now on its messages count
          resolve(sock);
          return;
        }
        if (sock === ws) onMessage(msg);
      });
      sock.on('unexpected-response', (req, res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error(`HTTP ${res.statusCode}: ${body.replace(/key=[^&\s"]+/g, 'key=…').slice(0, 300)}`), { code: 'http_refused' }));
        });
      });
      sock.on('close', (code, reason) => {
        clearTimeout(timer);
        const why = `${code} ${String(reason || '').slice(0, 300)}`;
        if (!ready) return reject(Object.assign(new Error(`closed before setupComplete: ${why}`), { code: 'setup_refused', closeCode: code, why }));
        if (sock === ws) onSocketClosed(why);
        return undefined;
      });
      sock.on('error', () => {}); // the close says why
    });
  }

  async function connect() {
    try {
      await open(null);
    } catch (err) {
      // A voice name the API does not know closes the socket before setupComplete: try once without it.
      if (err.code !== 'setup_refused' || !/voice/i.test(err.why || '')) throw err;
      log.warn(`[gemini] voice refused (${err.why.slice(0, 120)}); using the default voice`);
      withVoice = false;
      await open(null);
    }
  }

  const ready = connect();
  ready.catch(() => {}); // the conductor awaits it

  /** A new socket for the same session (goAway, or the socket dropped). */
  async function resume(why) {
    if (closed || resuming) return;
    if (!handle) return fail('closed', why);
    resuming = true;
    const old = ws;
    ws = null;
    try {
      old.close(1000);
    } catch {
      /* gone */
    }
    try {
      await open(handle);
      stats.resumes += 1;
      log.info(`[gemini] session resumed (${why})`);
      call('resumed');
    } catch (err) {
      fail('resume_failed', err.message);
    } finally {
      resuming = false;
    }
  }

  /** Our own close sets `closed` first, so any close seen here is a drop. */
  function onSocketClosed(why) {
    if (closed) return;
    resume(`socket closed ${why}`);
  }

  function onMessage(msg) {
    if (closed) return;
    if (msg.sessionResumptionUpdate && msg.sessionResumptionUpdate.resumable && msg.sessionResumptionUpdate.newHandle) {
      handle = msg.sessionResumptionUpdate.newHandle;
    }
    if (msg.goAway) {
      resume('goAway');
      return;
    }
    if (msg.toolCall && Array.isArray(msg.toolCall.functionCalls)) {
      stats.toolCalls += msg.toolCall.functionCalls.length;
      call('toolCalls', msg.toolCall.functionCalls.map((fc) => ({ id: fc.id, name: fc.name, args: fc.args || {} })));
    }
    const sc = msg.serverContent;
    if (!sc) return;
    if (sc.inputTranscription && sc.inputTranscription.text) call('heard', { text: sc.inputTranscription.text });
    if (sc.interrupted) call('interrupted');
    for (const part of (sc.modelTurn && sc.modelTurn.parts) || []) {
      if (part.inlineData && part.inlineData.data) {
        const pcm = resample(Buffer.from(part.inlineData.data, 'base64'));
        stats.bytesOut += pcm.length;
        if (pcm.length) call('audio', pcm);
      }
    }
    if (sc.outputTranscription && sc.outputTranscription.text) call('said', { text: sc.outputTranscription.text });
    if (sc.turnComplete) call('turnComplete');
  }

  const sendJson = (obj) => {
    if (closed || !ws || ws.readyState !== 1) return false;
    ws.send(JSON.stringify(obj));
    return true;
  };

  function close() {
    if (closed) return;
    closed = true;
    try {
      if (ws) ws.close(1000);
    } catch {
      /* gone */
    }
  }

  return {
    ready,
    push(pcm) {
      stats.framesIn += 1;
      sendJson({ realtimeInput: { audio: { data: Buffer.from(pcm).toString('base64'), mimeType: `audio/pcm;rate=${IN_RATE}` } } });
    },
    /** Text into the conversation, in order (a typed turn or a note for the model). turnComplete false: no reply to it now. */
    sendText(text, { turnComplete = true } = {}) {
      return sendJson({ clientContent: { turns: [{ role: 'user', parts: [{ text: String(text) }] }], turnComplete: Boolean(turnComplete) } });
    },
    respond(id, name, result) {
      return sendJson({ toolResponse: { functionResponses: [{ id, name, response: { result } }] } });
    },
    close,
    get closed() {
      return closed;
    },
    stats,
  };
}

module.exports = { createGeminiLane, createResampler, setupMessage, settingsFrom, VOICES, LANE_LANGS, GEMINI_WS };
