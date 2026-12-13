/*
  CarFix voice client, protocol version 1 (contracts/voice-socket.md).
  How to use it: contracts/voice-client.md.

    <script src="/voice-client.js"></script>
    const call = await CarfixVoice.connect({ session, role: 'customer', lang: 'kn', on: { … } });

  One plain script, one global (CarfixVoice), no build step and no dependencies. It
  owns the microphone (through voice-worklet.js, which must sit next to this file),
  playback of the agent's voice, interruptions, the hold music, the live line to a
  person at the desk, and the socket protocol. A page only reacts to events.

  The pure parts (frame packing, the interruption detector, the jitter planner, the
  close-code table) also load under Node for tests: require('../public/voice-client.js').
*/
(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root && root.document) root.CarfixVoice = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const PROTOCOL = 1;
  const RATE = 16000; // the microphone format both ways: PCM16 mono at 16 kHz
  const HEADER_BYTES = 8;
  const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
  const LOCALES = { en: 'en-IN', hi: 'hi-IN', kn: 'kn-IN', ta: 'ta-IN', te: 'te-IN' };

  // Where this script was loaded from, so the worklet is found beside it on any page.
  const SCRIPT_URL = root.document && root.document.currentScript ? root.document.currentScript.src : null;

  const DEFAULTS = {
    frameMs: 60, // microphone frames sent up (the contract allows 20 to 100 ms)
    levelMs: 20, // how often the worklet measures loudness
    levelEveryMs: 50, // how often on.level fires
    pingEveryMs: 10000, // replaced by ready.limits.pingEveryMs
    pongTimeoutMs: 20000, // no pong for this long: the connection is lost
    maxBufferedBytes: 64 * 1024, // a socket this far behind drops microphone frames instead of queueing them
    // Interrupting the agent by voice, decided here in the browser. While the agent's
    // voice plays, a level above `threshold` (RMS, 0..1; raised above ordinary speech
    // detection so the leftover echo of the agent does not count) for `duckMs` lowers the
    // agent's voice to duckGain; for `stopMs` it stops it and tells the server (barge_in).
    // Dips shorter than `gapMs` do not reset the count; longer ones restore the volume.
    // Raised after live tests: a person talking nearby, or a short "hmm", stopped the agent.
    // In a noisy room the bar rises: speech must be noiseRatio times the background noise
    // (measured while nobody speaks), up to maxThreshold.
    barge: { threshold: 0.06, duckMs: 150, stopMs: 700, gapMs: 120, noiseRatio: 3, maxThreshold: 0.25 },
    duckGain: 0.25,
    jitterMs: 100, // the live line to a person: how far ahead to play
    jitterMaxMs: 250, // further ahead than this, frames are dropped
    // The native-audio lane (Gemini Live): the agent's voice comes as a stream, faster than
    // real time, so it is queued (never dropped) and starts this far ahead.
    agentStreamMs: 80,
    holdVolume: 0.1,
    holdDipVolume: 0.03, // under a waiting line
    drainMs: 15000, // after the agent ends the call, time allowed to finish its last words
    deviceVoiceStartMs: 3000, // the browser's voice has not started a clause by then: report it played and go on
    hangupTimeoutMs: 3000,
    recognition: true, // use the browser's speech recognition when the server cannot listen
    workletUrl: null, // default: voice-worklet.js beside this script
  };

  /* ---------- the wire format ---------- */

  const isU32 = (n) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
  const isU16 = (n) => Number.isInteger(n) && n >= 0 && n <= 0xffff;

  function bytesOf(data) {
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return null;
  }

  /** A microphone frame: [seq u32][captureMs u32][PCM16 mono 16 kHz], little-endian. */
  function packUpFrame(seq, captureMs, pcm) {
    const buf = new ArrayBuffer(HEADER_BYTES + pcm.length * 2);
    const view = new DataView(buf);
    view.setUint32(0, seq >>> 0, true);
    view.setUint32(4, captureMs >>> 0, true);
    if (LITTLE_ENDIAN) new Int16Array(buf, HEADER_BYTES, pcm.length).set(pcm);
    else for (let i = 0; i < pcm.length; i++) view.setInt16(HEADER_BYTES + i * 2, pcm[i], true);
    return buf;
  }

  /** The same format read back (the person's microphone); null if it is not one. */
  function unpackUpFrame(data) {
    const b = bytesOf(data);
    if (!b || b.length < HEADER_BYTES + 2 || (b.length - HEADER_BYTES) % 2) return null;
    const view = new DataView(b.buffer, b.byteOffset, b.length);
    const n = (b.length - HEADER_BYTES) / 2;
    let pcm;
    if (LITTLE_ENDIAN && (b.byteOffset + HEADER_BYTES) % 2 === 0) {
      pcm = new Int16Array(b.buffer, b.byteOffset + HEADER_BYTES, n).slice();
    } else {
      pcm = new Int16Array(n);
      for (let i = 0; i < n; i++) pcm[i] = view.getInt16(HEADER_BYTES + i * 2, true);
    }
    return { seq: view.getUint32(0, true), captureMs: view.getUint32(4, true), pcm };
  }

  /** One chunk of a clause's audio: [genId u32][clauseId u16][chunk u16][bytes]. */
  function unpackAudioChunk(data) {
    const b = bytesOf(data);
    if (!b || b.length < HEADER_BYTES) return null;
    const view = new DataView(b.buffer, b.byteOffset, b.length);
    return { genId: view.getUint32(0, true), clauseId: view.getUint16(4, true), chunk: view.getUint16(6, true), bytes: b.slice(HEADER_BYTES) };
  }

  /** Chunk payloads in order as one file, or null if any is missing. */
  function joinChunks(parts, expected) {
    if (!Array.isArray(parts) || !Number.isInteger(expected) || expected < 1 || parts.length !== expected) return null;
    let size = 0;
    for (let i = 0; i < expected; i++) {
      if (!parts[i]) return null;
      size += parts[i].length;
    }
    const out = new Uint8Array(size);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }

  function pcm16ToFloat32(pcm) {
    const out = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
    return out;
  }

  /* ---------- interruption: a small state machine ---------- */

  /**
   * update(level, ms, threshold?) is fed every microphone level while armed (the agent's voice is
   * playing) and returns null, 'duck', 'restore' or 'stop'. After 'stop' it stays quiet
   * until disarmed and armed again. disarm() returns 'restore' if the voice was ducked.
   */
  function createBargeDetector(opts) {
    const o = Object.assign({}, DEFAULTS.barge, opts || {});
    let armed = false;
    let state = 'idle'; // idle | ducked | stopped
    let loudMs = 0;
    let quietMs = 0;

    const reset = () => {
      state = 'idle';
      loudMs = 0;
      quietMs = 0;
    };

    return {
      get state() {
        return armed ? state : 'off';
      },
      get armed() {
        return armed;
      },
      settings: o,
      arm() {
        if (armed) return;
        armed = true;
        reset();
      },
      disarm() {
        const was = state;
        armed = false;
        reset();
        return was === 'ducked' ? 'restore' : null;
      },
      update(level, ms, threshold = o.threshold) {
        if (!armed || state === 'stopped') return null;
        if (level >= threshold) {
          loudMs += ms;
          quietMs = 0;
        } else {
          quietMs += ms;
          if (quietMs > o.gapMs) {
            const was = state;
            reset();
            return was === 'ducked' ? 'restore' : null; // a cough, a door: the agent goes on
          }
          return null;
        }
        if (loudMs >= o.stopMs) {
          state = 'stopped';
          return 'stop';
        }
        if (state === 'idle' && loudMs >= o.duckMs) {
          state = 'ducked';
          return 'duck';
        }
        return null;
      },
    };
  }

  /* ---------- the live line: when to play each frame ---------- */

  /**
   * place(now, duration) returns when to start a piece of the live stream (seconds, the
   * audio clock), or null to drop it. The first piece, and the first after running dry,
   * starts targetMs ahead; pieces then follow back to back. A piece that would start more
   * than maxMs ahead is dropped: late live speech is worse than a short gap.
   */
  function createJitterPlanner(opts) {
    const o = Object.assign({ targetMs: DEFAULTS.jitterMs, maxMs: DEFAULTS.jitterMaxMs }, opts || {});
    let next = 0;
    let started = false;
    const stats = { placed: 0, dropped: 0, underruns: 0 };
    return {
      place(now, duration) {
        if (!started || next < now + 0.002) {
          if (started) stats.underruns += 1;
          started = true;
          next = now + o.targetMs / 1000;
        } else if (next - now > o.maxMs / 1000) {
          stats.dropped += 1;
          return null;
        }
        const at = next;
        next += duration;
        stats.placed += 1;
        return at;
      },
      reset() {
        started = false;
      },
      /** Seconds of audio still to play from `now` (0 when dry). */
      ahead(now) {
        return started ? Math.max(0, next - now) : 0;
      },
      stats,
    };
  }

  /* ---------- is the line alive? pings judged fairly ---------- */

  const lateFor = (everyMs) => everyMs + Math.max(1000, everyMs / 2);

  /**
   * When to ping, and when the line is lost. tick(now) runs on the ping timer and says:
   *   'ping'  send a ping now
   *   'wait'  a ping is out and has not had timeoutMs yet
   *   'lost'  the ping that is out has had no pong for timeoutMs, with the page awake
   * pong(now) is any pong from the server: the ping that was out is answered.
   *
   * Only an unanswered ping is judged, never the time since the last pong: browsers
   * slow timers in hidden tabs (to once a minute after five minutes) and stop them while
   * a phone sleeps, so a gap between ticks says nothing about the line. A tick that comes
   * more than lateMs after the one before does not judge either (the page may have been
   * asleep, with the pong still queued behind this tick): it sends a fresh ping, and a
   * later punctual tick judges that one.
   */
  function createPingWatch(opts) {
    const o = Object.assign({ everyMs: DEFAULTS.pingEveryMs, timeoutMs: DEFAULTS.pongTimeoutMs, lateMs: null }, opts || {});
    let lateMs = o.lateMs || lateFor(o.everyMs);
    let lastTick = null;
    let waitingSince = null; // when the unanswered ping went out
    return {
      /** (Re)start the timer at `now`, optionally with a new interval; a ping already out stays out. */
      start(now, everyMs) {
        if (everyMs) lateMs = o.lateMs || lateFor(everyMs);
        lastTick = now;
      },
      tick(now) {
        const late = lastTick !== null && now - lastTick > lateMs;
        lastTick = now;
        if (waitingSince === null || late) {
          waitingSince = now;
          return 'ping';
        }
        return now - waitingSince >= o.timeoutMs ? 'lost' : 'wait';
      },
      pong() {
        waitingSince = null;
      },
      get waiting() {
        return waitingSince !== null;
      },
    };
  }

  /* ---------- errors and close codes, in plain words ---------- */

  // [retry, message]
  const ERRORS = {
    bad_token: [false, 'This voice session is not valid. Start a new one.'],
    token_expired: [true, 'The voice session expired before the call started. Try again.'],
    session_in_use: [false, 'This voice session is already in use.'],
    session_ended: [false, 'This call is over. Start a new session to call again.'],
    replaced: [false, 'The desk was opened in another tab or window.'],
    server_busy: [true, 'Too many calls right now. Try again in a few seconds.'],
    server_shutdown: [true, 'The server is restarting. Call again in a moment.'],
    // Our side dropped the call (a restart or deploy). Calling again within 10 minutes picks it up.
    server_restart: [true, 'The call dropped on our side. Tap to call again.'],
    // A newer call from the same customer (another device, or a retry) took over this one.
    call_replaced: [false, 'You called from another device.'],
    conductor_unavailable: [true, 'The agent could not start. Try again later.'],
    unsupported_version: [false, 'This page is out of date. Reload it.'],
    hello_timeout: [false, 'The call did not start in time.'],
    protocol_error: [false, 'The page sent too many bad messages.'],
    too_many_messages: [false, 'The page sent too many messages.'],
    message_too_big: [false, 'The page sent a message that was too large.'],
    connection_lost: [true, 'The connection was lost. Tap to call again.'],
    stt_error: [true, 'Speech to text had a passing problem.'],
    stt_unavailable: [false, 'The agent can no longer hear the microphone. Type instead.'],
    tts_failed: [false, "The agent's voice failed; the browser's voice takes over."],
    tts_unavailable: [false, "The agent's voice is unavailable; the browser's voice takes over."],
    no_audio: [true, 'No microphone sound is reaching the agent.'],
    conductor_error: [true, 'The agent had a problem with that turn.'],
    internal: [true, 'The server had a problem; the call goes on.'],
    no_microphone: [false, 'The microphone is not available. Type instead.'],
    audio_blocked: [true, 'The browser is holding back sound. Tap the page to hear the agent.'],
    no_session: [false, 'No voice session was given.'],
    session_failed: [true, 'Could not get a voice session.'],
    caller_gone: [false, 'That caller has already hung up.'],
    not_waiting: [false, 'Someone else took that call.'],
    desk_busy: [false, 'You are already on a call.'],
    no_such_ticket: [false, 'That call is not in the queue.'],
    not_on_call: [false, 'You are not on that call.'],
  };
  // Server errors that are followed by the socket closing.
  const CLOSING_ERRORS = new Set(['bad_token', 'token_expired', 'session_in_use', 'session_ended', 'server_busy', 'unsupported_version', 'conductor_unavailable']);

  function errorFor(code, retry) {
    const known = ERRORS[code];
    return {
      code,
      retry: retry === undefined ? Boolean(known && known[0]) : Boolean(retry),
      message: known ? known[1] : `Something went wrong (${code}).`,
    };
  }

  const CLOSE_CODES = {
    1001: 'server_restart',
    1006: 'connection_lost',
    1009: 'message_too_big',
    1011: 'conductor_unavailable',
    1013: 'server_busy',
    4400: 'protocol_error',
    4408: 'hello_timeout',
    4410: 'session_ended',
    4426: 'unsupported_version',
    4429: 'too_many_messages',
  };

  /**
   * What a close means for the page: { error: {code, retry, message} | null, reason }.
   * `ended` is the server's `ended` message, if one came first.
   */
  function describeClose(code, reason, opts) {
    const o = opts || {};
    const why = String(reason || '');
    if (o.ended && (code === 1000 || code === 1005)) return { error: null, reason: o.ended.reason || 'ended' };
    if (code === 1000) return { error: null, reason: why || 'closed' };
    if (code === 4401) {
      const c = why === 'token_expired' ? 'token_expired' : 'bad_token';
      return { error: errorFor(c), reason: c };
    }
    if (code === 4409) {
      // A caller replaced by their own newer call: reason 'replaced', "You called from another device."
      if (why === 'replaced' && o.role !== 'desk') return { error: errorFor('call_replaced'), reason: 'replaced' };
      const c = why === 'replaced' || o.role === 'desk' ? 'replaced' : 'session_in_use';
      return { error: errorFor(c), reason: c };
    }
    const known = CLOSE_CODES[code];
    if (known) return { error: errorFor(known), reason: known };
    return { error: errorFor('connection_lost'), reason: 'connection_lost' };
  }

  /* ---------- the call ---------- */

  function mergeSettings(s) {
    const given = s || {};
    const out = Object.assign({}, DEFAULTS, given);
    out.barge = Object.assign({}, DEFAULTS.barge, given.barge || {});
    if (!out.workletUrl) out.workletUrl = SCRIPT_URL ? new URL('voice-worklet.js', SCRIPT_URL).href : 'voice-worklet.js';
    return out;
  }

  async function resolveSession(session) {
    const s = typeof session === 'function' ? await session() : await session;
    if (!s || typeof s !== 'object') throw Object.assign(new Error('No voice session was given.'), { code: 'no_session' });
    let url = typeof s.wsUrl === 'string' && s.wsUrl ? s.wsUrl : null;
    const loc = root.location;
    if (!url && s.token && loc) url = `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}/v1/session?token=${encodeURIComponent(s.token)}`;
    if (!url) throw Object.assign(new Error('The voice session has no wsUrl or token.'), { code: 'no_session' });
    // A secure page cannot open ws:// (a server behind TLS without TRUST_PROXY says ws://).
    if (loc && loc.protocol === 'https:' && url.startsWith('ws://')) url = `wss://${url.slice(5)}`;
    return { wsUrl: url, sessionId: s.sessionId || null };
  }

  /**
   * Start a call (role 'customer') or open the desk (role 'desk'). Resolves with the call
   * once the server says `ready`; rejects (after on.error and on.ended) if it cannot start.
   */
  async function connect(options) {
    const o = options || {};
    const role = o.role === 'desk' ? 'desk' : 'customer';
    const lang = LOCALES[o.lang] ? o.lang : 'en';
    const on = o.on || {};
    const set = mergeSettings(o.settings);

    const c = {
      ws: null,
      ctx: null,
      master: null,
      speechGain: null,
      lineGain: null,
      stream: null,
      track: null,
      micNode: null,
      micSource: null,
      sink: null,
      micOk: false,
      echoCancel: true,
      ready: false,
      sessionId: null,
      limits: { maxAudioFrameBytes: 3208, maxTextChars: 500, pingEveryMs: set.pingEveryMs },
      state: null,
      lane: { value: null, reason: null, listen: 'client', speak: 'client' },
      seq: 0,
      muted: false,
      finished: false,
      endInfo: null,
      hangingUp: false,
      lostWhy: null,
      onCall: false,
      ticketId: null,
      pingTimer: null,
      hangTimer: null,
      lastServerError: null,
      stats: { framesSent: 0, framesDropped: 0, audioChunks: 0, clausesPlayed: 0, deviceVoice: 0, lineIn: 0, lineDropped: 0, bargeIns: 0 },
    };

    function emit(name, data) {
      const fn = on[name];
      if (typeof fn !== 'function') return;
      try {
        fn(data);
      } catch (err) {
        if (root.console) root.console.error(`[CarfixVoice] on.${name} failed:`, err);
      }
    }

    let resolveReady;
    let rejectReady;
    const readyPromise = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    readyPromise.catch(() => {}); // the caller of connect() gets it
    let resolveEnded;
    const endedPromise = new Promise((resolve) => {
      resolveEnded = resolve;
    });

    /* ----- audio set-up: inside the user's tap, before anything is awaited ----- */

    const AC = root.AudioContext || root.webkitAudioContext;
    if (AC) {
      try {
        c.ctx = new AC({ latencyHint: 'interactive' });
        c.master = c.ctx.createGain();
        c.master.connect(c.ctx.destination);
        c.speechGain = c.ctx.createGain();
        c.speechGain.connect(c.master);
        c.lineGain = c.ctx.createGain();
        c.lineGain.connect(c.master);
        const resumed = c.ctx.resume();
        if (resumed && resumed.catch) resumed.catch(() => {});
      } catch {
        c.ctx = null;
      }
    }
    unlockSynth();

    // Browsers hold sound back until the person touches the page: resume on the first touch.
    const GESTURES = ['pointerdown', 'keydown', 'touchend'];
    const onGesture = () => {
      if (c.ctx && c.ctx.state === 'suspended') {
        const p = c.ctx.resume();
        if (p && p.catch) p.catch(() => {});
      }
    };
    const doc = root.document;
    if (doc && doc.addEventListener) for (const g of GESTURES) doc.addEventListener(g, onGesture, true);

    function unlockSynth() {
      const synth = root.speechSynthesis;
      if (!synth || !root.SpeechSynthesisUtterance) return;
      try {
        const u = new root.SpeechSynthesisUtterance(' ');
        u.volume = 0;
        synth.speak(u);
        if (synth.getVoices) synth.getVoices();
      } catch {
        /* no voice on this device */
      }
    }

    const pingWatch = createPingWatch({ everyMs: set.pingEveryMs, timeoutMs: set.pongTimeoutMs });
    const player = createPlayer();
    const hold = createHoldMusic();
    const line = createLine();
    const agentLine = createLine({ targetMs: set.agentStreamMs, maxMs: 10 * 60 * 1000 }); // the native-audio lane's voice
    const detector = createBargeDetector(set.barge);
    const recognizer = role === 'customer' ? createRecognizer() : null;

    /* ----- the socket ----- */

    const isOpen = () => Boolean(c.ws) && c.ws.readyState === 1;

    function send(msg) {
      if (!isOpen()) return false;
      try {
        c.ws.send(JSON.stringify(msg));
        return true;
      } catch {
        return false;
      }
    }

    function openSocket(url) {
      let ws;
      try {
        ws = new root.WebSocket(url);
      } catch {
        return finish(1006, 'bad_url');
      }
      ws.binaryType = 'arraybuffer';
      c.ws = ws;
      ws.onopen = () => {
        startPing(c.limits.pingEveryMs || set.pingEveryMs);
        if (role === 'desk') send({ type: 'hello', v: PROTOCOL, client: 'web' });
        else {
          send({
            type: 'hello',
            v: PROTOCOL,
            client: 'web',
            in: c.micOk ? 'pcm16/16000' : 'none', // no microphone: the server will not listen
            // audio/pcm: we can play the native-audio lane's stream (the agent's voice from Gemini Live).
            out: c.ctx ? ['audio/mpeg', 'audio/pcm;rate=16000'] : ['none'], // no audio output: the server sends text only
            echoCancel: c.echoCancel,
            dev: Boolean(o.dev), // the developer panel (the server decides if it is allowed)
          });
        }
      };
      ws.onmessage = (event) => {
        if (c.finished) return;
        if (typeof event.data === 'string') onJson(event.data);
        else onBinary(event.data);
      };
      ws.onerror = () => {}; // the close event that follows says what happened
      ws.onclose = (event) => finish(event.code, event.reason);
      return null;
    }

    function closeSocket(code, reason) {
      const ws = c.ws;
      if (!ws) return;
      try {
        if (ws.readyState === 0 || ws.readyState === 1) ws.close(code, reason);
      } catch {
        /* already closing */
      }
    }

    function startPing(every) {
      clearInterval(c.pingTimer);
      pingWatch.start(Date.now(), every);
      c.pingTimer = setInterval(() => {
        if (!isOpen()) return;
        const act = pingWatch.tick(Date.now());
        if (act === 'ping') send({ type: 'ping' });
        else if (act === 'lost') {
          c.lostWhy = 'no_pong';
          closeSocket(4000, 'no_pong');
          finish(1006, 'no_pong');
        }
      }, every);
    }

    /* ----- messages from the server ----- */

    function onJson(text) {
      let m;
      try {
        m = JSON.parse(text);
      } catch {
        return;
      }
      if (!m || typeof m.type !== 'string') return;
      switch (m.type) {
        case 'pong':
          pingWatch.pong(Date.now());
          return;
        case 'ready':
          return onReady(m);
        case 'error':
          return onServerError(m);
        case 'partial':
        case 'final':
          return emit(m.type, m);
        default:
          return role === 'desk' ? onDeskMessage(m) : onCallerMessage(m);
      }
    }

    function onReady(m) {
      c.ready = true;
      c.sessionId = m.sessionId || c.sessionId;
      c.limits = Object.assign({}, c.limits, m.limits || {});
      if (c.limits.pingEveryMs && c.limits.pingEveryMs !== set.pingEveryMs) startPing(c.limits.pingEveryMs);
      emit('ready', m);
      resolveReady();
      updateRecognition();
    }

    function onServerError(m) {
      const code = String(m.code || 'error');
      if (code === 'unsupported_input' && !c.micOk) return; // expected: we said there is no microphone
      const fatal = CLOSING_ERRORS.has(code);
      if (fatal) c.lastServerError = code;
      emit('error', Object.assign(errorFor(code, m.retry), { fatal }));
    }

    function onCallerMessage(m) {
      switch (m.type) {
        case 'lane':
          c.lane = {
            value: m.value || null,
            reason: m.reason || null,
            listen: m.listen === 'server' ? 'server' : 'client',
            speak: m.speak === 'server' ? 'server' : 'client',
          };
          emit('lane', m);
          return updateRecognition();
        case 'state':
          return onState(m);
        case 'say':
          // The native-audio lane: the voice is the stream; the text is only for captions.
          if (m.lane === 'native-audio') return emit('say', m);
          // The greeting plays to the end: talking over it does not stop it (a phone call's opening line).
          c.noBarge = m.promptId === 'v1.greet' || m.promptId === 'v1.remind_greet';
          player.say(m, c.lane.speak !== 'server' || !c.ctx);
          return emit('say', m);
        case 'audio_start':
          return player.audioStart(m);
        case 'audio_end':
          return player.audioEnd(m);
        case 'clear':
          player.clear(m.genId);
          agentLine.stop(); // the native-audio lane: the caller talked over it
          return emit('clear', m);
        case 'hold':
          if (m.state === 'waiting') hold.start();
          else hold.stop();
          return emit('hold', m);
        case 'caption':
          return emit('caption', m);
        case 'dev':
          // A line for the developer panel: { t, name, data }.
          return emit('dev', m);
        case 'resumed':
          // The call picked up where it dropped: from 'connection_lost', 'other_device' or 'server_restart'.
          return emit('resumed', m);
        case 'call':
          // What the customer app shows of the call: { view: { callId, status, step, offer, booking, … } }.
          return emit('call', m);
        case 'ended':
          c.endInfo = { reason: m.reason || 'ended', caseRef: m.caseRef == null ? null : m.caseRef };
          hold.stop();
          if (recognizer) recognizer.stop();
          return null;
        default:
          return null; // a message type this version does not know
      }
    }

    function onState(m) {
      const prev = c.state;
      c.state = m.value;
      if (prev === 'holding' && c.state !== 'holding') hold.stop();
      if (c.state === 'with_person') {
        player.stopAll(); // the person has the floor
        agentLine.stop();
        line.stop();
      } else if (prev === 'with_person') {
        line.stop();
      }
      if (c.state === 'ended') {
        hold.stop();
        if (recognizer) recognizer.stop();
      }
      emit('state', m);
      updateRecognition();
    }

    function onDeskMessage(m) {
      switch (m.type) {
        case 'queue':
          return emit('queue', m);
        case 'offer':
          return emit('offer', m);
        case 'connected':
          c.onCall = true;
          c.ticketId = m.ticketId || null;
          line.stop();
          return emit('connected', m);
        case 'call_ended':
          if (!m.ticketId || !c.ticketId || m.ticketId === c.ticketId) {
            c.onCall = false;
            c.ticketId = null;
            line.stop();
          }
          return emit('callEnded', m);
        case 'event':
          return emit('event', m);
        default:
          return null;
      }
    }

    function onBinary(data) {
      if (role === 'desk') {
        if (c.onCall) line.push(data); // the caller's microphone
        return;
      }
      // Messages are in order: the decoder switches exactly at the state message.
      if (c.state === 'with_person') return line.push(data);
      // …and at the lane message: on native-audio, [seq u32][genId u32][PCM16] of the agent's voice.
      if (c.lane.value === 'native-audio') return agentLine.push(data);
      return player.chunk(unpackAudioChunk(data));
    }

    /* ----- the microphone ----- */

    async function openMic() {
      const md = root.navigator && root.navigator.mediaDevices;
      if (!c.ctx || !md || !md.getUserMedia) throw Object.assign(new Error('This browser has no microphone access.'), { name: 'NotSupportedError' });
      if (!c.ctx.audioWorklet || !root.AudioWorkletNode) throw Object.assign(new Error('This browser cannot process microphone audio.'), { name: 'NotSupportedError' });
      const stream = await md.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      c.stream = stream; // from here on, every exit path releases it
      if (c.finished) throw new Error('The call ended while the microphone was opening.');
      await c.ctx.audioWorklet.addModule(set.workletUrl);
      if (c.finished) throw new Error('The call ended while the microphone was opening.');
      const node = new root.AudioWorkletNode(c.ctx, 'carfix-mic', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: { outRate: RATE, frameMs: set.frameMs, levelMs: set.levelMs },
      });
      const source = c.ctx.createMediaStreamSource(stream);
      const sink = c.ctx.createGain();
      sink.gain.value = 0; // keeps the worklet running without playing the microphone back
      source.connect(node);
      node.connect(sink);
      sink.connect(c.ctx.destination);
      node.port.onmessage = (event) => onWorklet(event.data);
      c.micNode = node;
      c.micSource = source;
      c.sink = sink;
      c.track = (stream.getAudioTracks && stream.getAudioTracks()[0]) || null;
      if (c.track) c.track.enabled = !c.muted;
      const settings = c.track && c.track.getSettings ? c.track.getSettings() : {};
      c.echoCancel = settings.echoCancellation !== false;
    }

    function stopMic() {
      if (c.micNode) {
        try {
          c.micNode.port.postMessage({ type: 'stop' });
          c.micNode.port.onmessage = null;
          c.micNode.disconnect();
        } catch {
          /* already gone */
        }
      }
      for (const n of [c.micSource, c.sink]) {
        try {
          if (n) n.disconnect();
        } catch {
          /* already gone */
        }
      }
      if (c.stream && c.stream.getTracks) {
        for (const t of c.stream.getTracks()) {
          try {
            t.stop();
          } catch {
            /* already stopped */
          }
        }
      }
      c.micNode = c.micSource = c.sink = c.stream = c.track = null;
      c.micOk = false;
    }

    function onWorklet(msg) {
      if (!msg || c.finished) return;
      if (msg.type === 'frame') onMicFrame(msg.pcm, msg.at);
      else if (msg.type === 'level') onMicLevel(msg.rms);
    }

    function sendsMic() {
      if (!c.ready || !c.micOk || !isOpen()) return false;
      if (role === 'desk') return c.onCall;
      if (c.state === 'ended') return false;
      return c.state === 'with_person' || c.lane.listen === 'server';
    }

    function onMicFrame(pcm, at) {
      if (!pcm || !sendsMic()) return;
      if (c.ws.bufferedAmount > set.maxBufferedBytes) {
        c.stats.framesDropped += 1; // the line is behind: live audio that is late is no use
        return;
      }
      const maxSamples = Math.max(1, Math.floor(((c.limits.maxAudioFrameBytes || 3208) - HEADER_BYTES) / 2));
      const startMs = Math.floor((Number(at) || 0) / (RATE / 1000));
      for (let off = 0; off < pcm.length; off += maxSamples) {
        const part = pcm.subarray(off, off + maxSamples);
        try {
          c.ws.send(packUpFrame(c.seq, startMs + Math.floor(off / (RATE / 1000)), part));
        } catch {
          return;
        }
        c.seq = (c.seq + 1) >>> 0;
        c.stats.framesSent += 1;
      }
    }

    let levelPeak = 0;
    let levelAt = 0;
    function onMicLevel(rms) {
      const level = c.muted ? 0 : Number(rms) || 0;
      if (role === 'customer' && !c.noBarge) {
        if (!detector.armed) trackNoise(level);
        const act = detector.update(level, set.levelMs, bargeThreshold());
        if (act === 'duck') player.duck(true);
        else if (act === 'restore') player.duck(false);
        else if (act === 'stop') bargeIn('voice');
      }
      levelPeak = Math.max(levelPeak, level);
      const now = Date.now();
      if (now - levelAt >= set.levelEveryMs) {
        emit('level', { level: Math.min(1, Math.sqrt(levelPeak) * 1.6), rms: levelPeak });
        levelPeak = 0;
        levelAt = now;
      }
    }

    /* The room's background noise, measured while the agent is quiet: it falls quickly
       (a pause shows the true floor) and rises slowly (a word is not noise). */
    let noiseFloor = 0;
    function trackNoise(level) {
      noiseFloor = level < noiseFloor ? noiseFloor * 0.8 + level * 0.2 : noiseFloor * 0.998 + level * 0.002;
    }
    const bargeThreshold = () => Math.min(set.barge.maxThreshold, Math.max(set.barge.threshold, noiseFloor * set.barge.noiseRatio));

    /** Stop the agent's voice and tell the server. `by` is 'voice' or 'tap'. */
    function bargeIn(by) {
      if (role !== 'customer' || c.state === 'with_person' || c.finished) return false;
      const r = player.interrupt();
      if (detector.disarm() === 'restore') player.duck(false);
      if (!r) return false;
      c.stats.bargeIns += 1;
      send({ type: 'barge_in', genId: r.genId, clauseId: r.clauseId, playedMs: r.playedMs });
      emit('interrupted', Object.assign({ by }, r));
      return true;
    }

    /* ----- the agent's voice ----- */

    function createPlayer() {
      let gen = 0; // the newest generation seen
      let stopped = 0; // nothing at or below this genId plays
      let clauses = []; // the newest generation's clauses, in the order they arrived
      let current = null; // what is playing: { x, src | utterance, startedAt, startedWall, timer }
      let wasActive = false;
      let draining = false;
      let drainDone = null;
      let blockedWarned = false;

      const live = (genId) => genId === gen && genId > stopped;
      const find = (genId, clauseId) => (live(genId) ? clauses.find((x) => x.clauseId === clauseId && !x.done) || null : null);
      const pendingWork = () => clauses.some((x) => !x.done);

      function sendPlayed(x, state, playedMs) {
        send({ type: 'played', genId: x.genId, clauseId: x.clauseId, state, playedMs: Math.max(0, Math.round(playedMs)) });
      }

      function elapsed(entry) {
        if (entry.src && c.ctx) return Math.max(0, (c.ctx.currentTime - entry.startedAt) * 1000);
        return Math.max(0, Date.now() - entry.startedWall);
      }

      function setActive() {
        const active = Boolean(current);
        if (active !== wasActive) {
          wasActive = active;
          onPlayerActive(active);
        }
        if (!current && !pendingWork() && drainDone) {
          const done = drainDone;
          drainDone = null;
          done();
        }
      }

      function say(m, deviceVoice) {
        if (!isU32(m.genId) || !Array.isArray(m.clauses)) return;
        if (m.genId <= stopped || m.genId < gen) return; // old: never plays
        if (m.genId > gen) {
          stopCurrent(); // a newer generation replaces everything older
          gen = m.genId;
          clauses = [];
        }
        for (const cl of m.clauses) {
          if (!cl || !isU16(cl.clauseId) || typeof cl.text !== 'string') continue;
          clauses.push({
            genId: m.genId,
            clauseId: cl.clauseId,
            text: cl.text,
            lang: LOCALES[m.lang] ? m.lang : lang,
            status: deviceVoice ? 'device' : 'waiting', // waiting | receiving | decoding | ready | device
            parts: [],
            buffer: null,
            done: false,
          });
        }
        pump();
      }

      function audioStart(m) {
        const x = find(m.genId, m.clauseId);
        if (!x || x.status === 'device') return;
        x.status = 'receiving';
        x.parts = [];
      }

      function chunk(p) {
        if (!p) return;
        c.stats.audioChunks += 1;
        const x = find(p.genId, p.clauseId);
        if (x && x.status === 'receiving') x.parts[p.chunk] = p.bytes;
      }

      function decode(bytes) {
        return new Promise((resolve, reject) => {
          const p = c.ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), resolve, reject);
          if (p && p.then) p.then(resolve, reject);
        });
      }

      function audioEnd(m) {
        const x = find(m.genId, m.clauseId);
        if (!x) return;
        const joined = m.failed ? null : joinChunks(x.parts, m.chunks);
        x.parts = [];
        if (!joined || !c.ctx) {
          x.status = 'device'; // the server could not voice it: the browser's voice says it
          pump();
          return;
        }
        x.status = 'decoding';
        decode(joined).then(
          (buffer) => {
            if (x.done || !live(x.genId)) return;
            x.buffer = buffer;
            x.status = 'ready';
            pump();
          },
          () => {
            if (x.done || !live(x.genId)) return;
            x.status = 'device';
            pump();
          },
        );
      }

      function pump() {
        if (current) return;
        if (gen <= stopped) return setActive();
        const next = clauses.find((x) => !x.done);
        if (!next) return setActive();
        if (next.status === 'ready') return playBuffer(next);
        if (next.status === 'device') return playDevice(next);
        if (draining && (next.status === 'waiting' || next.status === 'receiving')) {
          next.done = true; // the call is over: what has not arrived never will
          return pump();
        }
        return setActive(); // its audio is still on the way
      }

      function playBuffer(x) {
        const ctx = c.ctx;
        if (ctx.state !== 'running') {
          const p = ctx.resume();
          if (p && p.catch) p.catch(() => {});
          // resume() is not instant; if sound is still held back after a moment, say so once.
          setTimeout(() => {
            if (blockedWarned || c.finished || ctx.state !== 'suspended') return;
            blockedWarned = true;
            emit('error', Object.assign(errorFor('audio_blocked'), { fatal: false }));
          }, 700);
        }
        const src = ctx.createBufferSource();
        src.buffer = x.buffer;
        src.connect(c.speechGain);
        const entry = { x, src, startedAt: ctx.currentTime, startedWall: Date.now() };
        current = entry;
        src.onended = () => {
          if (current !== entry) return;
          current = null;
          x.done = true;
          c.stats.clausesPlayed += 1;
          sendPlayed(x, 'ended', x.buffer.duration * 1000);
          pump();
        };
        src.start();
        sendPlayed(x, 'started', 0);
        emit('caption', { genId: x.genId, clauseId: x.clauseId, text: x.text, lang: x.lang, voice: 'server' });
        setActive();
      }

      /** The device's own voice for a clause (speechSynthesis), still reporting played. */
      function playDevice(x) {
        const synth = root.speechSynthesis;
        const Utterance = root.SpeechSynthesisUtterance;
        const voice = synth && Utterance ? pickVoice(synth, x.lang) : false;
        if (!synth || !Utterance || voice === false) return skip(x);
        c.stats.deviceVoice += 1;
        const u = new Utterance(x.text);
        u.lang = LOCALES[x.lang] || 'en-IN';
        if (voice) u.voice = voice;
        const entry = { x, utterance: u, startedWall: Date.now(), timer: null };
        current = entry;
        let started = false;
        const start = () => {
          if (started || current !== entry) return;
          started = true;
          entry.startedWall = Date.now();
          sendPlayed(x, 'started', 0);
        };
        const finishClause = () => {
          if (current !== entry) return;
          clearTimeout(entry.timer);
          current = null;
          x.done = true;
          c.stats.clausesPlayed += 1;
          if (!started) {
            started = true;
            sendPlayed(x, 'started', 0);
          }
          sendPlayed(x, 'ended', Date.now() - entry.startedWall);
          pump();
        };
        u.onstart = () => {
          start();
          clearTimeout(entry.timer);
          entry.timer = setTimeout(finishClause, 4000 + x.text.length * 140); // some browsers never say "end"
        };
        u.onend = finishClause;
        u.onerror = finishClause;
        entry.timer = setTimeout(finishClause, set.deviceVoiceStartMs); // it never started: move on
        emit('caption', { genId: x.genId, clauseId: x.clauseId, text: x.text, lang: x.lang, voice: 'device' });
        try {
          // Nothing of ours is speaking now, so anything still queued (the silent unlock, a
          // cancelled line) is stale; left there it would hold this clause back.
          if (synth.speaking || synth.pending) synth.cancel();
          if (synth.resume) synth.resume();
          synth.speak(u);
        } catch {
          finishClause();
          return;
        }
        setActive();
      }

      /** A clause that cannot be played at all: shown, and reported as played. */
      function skip(x) {
        x.done = true;
        sendPlayed(x, 'started', 0);
        sendPlayed(x, 'ended', 0);
        emit('caption', { genId: x.genId, clauseId: x.clauseId, text: x.text, lang: x.lang, voice: 'none' });
        pump();
      }

      function stopCurrent() {
        const cur = current;
        current = null;
        if (!cur) return;
        if (cur.src) {
          cur.src.onended = null;
          try {
            cur.src.stop();
            cur.src.disconnect();
          } catch {
            /* already stopped */
          }
        }
        if (cur.utterance) {
          clearTimeout(cur.timer);
          cur.utterance.onstart = cur.utterance.onend = cur.utterance.onerror = null;
          try {
            root.speechSynthesis.cancel();
          } catch {
            /* nothing to cancel */
          }
        }
        duck(false);
      }

      function duck(on) {
        if (!c.speechGain || !c.ctx) return;
        try {
          c.speechGain.gain.setTargetAtTime(on ? set.duckGain : 1, c.ctx.currentTime, 0.03);
        } catch {
          c.speechGain.gain.value = on ? set.duckGain : 1;
        }
      }

      return {
        say,
        audioStart,
        chunk,
        audioEnd,
        duck,
        get active() {
          return Boolean(current);
        },
        get genId() {
          return gen;
        },
        /** Stop for a tap or the caller's voice: { genId, clauseId, playedMs } or null. */
        interrupt() {
          if (gen <= stopped) return null;
          let clauseId;
          let playedMs = 0;
          if (current) {
            clauseId = current.x.clauseId;
            playedMs = elapsed(current);
          } else {
            const next = clauses.find((x) => !x.done);
            if (!next) return null;
            clauseId = next.clauseId;
          }
          const genId = gen;
          stopped = gen;
          stopCurrent();
          clauses = [];
          setActive();
          return { genId, clauseId, playedMs: Math.round(playedMs) };
        },
        /** The server's clear: that generation and older stop at once, with no `played ended`. */
        clear(genId) {
          if (!isU32(genId)) return;
          if (genId > stopped) stopped = genId;
          if (genId >= gen) {
            stopCurrent();
            clauses = [];
          }
          setActive();
        },
        stopAll() {
          stopped = Math.max(stopped, gen);
          stopCurrent();
          clauses = [];
          setActive();
        },
        /** Play what has already arrived, then resolve (or after ms). */
        drain(ms) {
          draining = true;
          return new Promise((resolve) => {
            const timer = setTimeout(() => {
              drainDone = null;
              resolve();
            }, ms);
            drainDone = () => {
              clearTimeout(timer);
              resolve();
            };
            pump();
            setActive();
          });
        },
      };
    }

    /** The device's voice for a language: a voice, null (none listed yet: try anyway), or false (none for it). */
    function pickVoice(synth, id) {
      const voices = synth.getVoices ? synth.getVoices() : [];
      if (!voices || !voices.length) return null;
      const want = (LOCALES[id] || 'en-IN').toLowerCase();
      const base = want.split('-')[0];
      const tag = (v) => String(v.lang || '').replace('_', '-').toLowerCase();
      return voices.find((v) => tag(v) === want) || voices.find((v) => tag(v).split('-')[0] === base) || false;
    }

    function onPlayerActive(active) {
      hold.dip(active);
      if (active && role === 'customer' && c.state !== 'with_person') detector.arm();
      else if (detector.disarm() === 'restore') player.duck(false);
      updateRecognition();
      emit('playing', { active });
    }

    /* ----- the hold music: made here, so there is no file and nothing to license ----- */

    function createHoldMusic() {
      // A slow I - vi - IV - V in D major: soft triangle pads under a gentle sine arpeggio.
      const CHORDS = [
        [146.83, 185.0, 220.0, 277.18], // D maj7
        [123.47, 146.83, 185.0, 220.0], // B m7
        [98.0, 123.47, 146.83, 185.0], // G maj7
        [110.0, 138.59, 164.81, 220.0], // A
      ];
      const ARPEGGIO = [0, 1, 2, 3, 2, 1, 2, 3];
      const BAR = 4; // seconds a chord
      let out = null;
      let filter = null;
      let timer = null;
      let nextAt = 0;
      let step = 0;
      let playing = false;
      const nodes = new Set();

      function voiceNote(freq, at, dur, type, peak, attack, shape) {
        const ctx = c.ctx;
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = type;
        osc.frequency.value = freq;
        g.gain.setValueAtTime(0, at);
        g.gain.linearRampToValueAtTime(peak, at + attack);
        if (shape === 'pad') {
          g.gain.setValueAtTime(peak, at + dur - 1.4);
          g.gain.linearRampToValueAtTime(0, at + dur);
        } else {
          g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
        }
        osc.connect(g);
        g.connect(filter);
        osc.start(at);
        osc.stop(at + dur + 0.05);
        nodes.add(osc);
        osc.onended = () => {
          nodes.delete(osc);
          try {
            g.disconnect();
          } catch {
            /* gone */
          }
        };
      }

      function schedule() {
        if (!playing || !c.ctx) return;
        // The timer can stall (a hidden tab, a sleeping phone) while the audio clock runs on.
        // Bars that were missed are skipped: scheduled late, they would all sound at once.
        if (nextAt < c.ctx.currentTime) nextAt = c.ctx.currentTime + 0.05;
        while (nextAt < c.ctx.currentTime + 1.5) {
          const chord = CHORDS[step % CHORDS.length];
          for (const f of chord) voiceNote(f, nextAt, BAR + 0.8, 'triangle', 0.05, 0.9, 'pad');
          ARPEGGIO.forEach((k, i) => voiceNote(chord[k] * 2, nextAt + (i * BAR) / ARPEGGIO.length, 1.3, 'sine', 0.035, 0.012, 'bell'));
          nextAt += BAR;
          step += 1;
        }
      }

      return {
        start() {
          if (playing || !c.ctx || c.finished) return;
          playing = true;
          const ctx = c.ctx;
          out = ctx.createGain();
          out.gain.value = 0;
          filter = ctx.createBiquadFilter();
          filter.type = 'lowpass';
          filter.frequency.value = 1400;
          filter.connect(out);
          out.connect(c.master);
          out.gain.setTargetAtTime(player.active ? set.holdDipVolume : set.holdVolume, ctx.currentTime, 0.5);
          nextAt = ctx.currentTime + 0.05;
          step = 0;
          schedule();
          timer = setInterval(schedule, 250);
        },
        stop() {
          if (!playing) return;
          playing = false;
          clearInterval(timer);
          const o2 = out;
          const playingNodes = [...nodes];
          nodes.clear();
          if (!c.ctx || !o2) return;
          try {
            o2.gain.setTargetAtTime(0, c.ctx.currentTime, 0.12);
          } catch {
            /* closed */
          }
          setTimeout(() => {
            for (const osc of playingNodes) {
              try {
                osc.stop();
              } catch {
                /* already stopped */
              }
            }
            try {
              o2.disconnect();
            } catch {
              /* gone */
            }
          }, 600);
        },
        dip(down) {
          if (!playing || !out || !c.ctx) return;
          try {
            out.gain.setTargetAtTime(down ? set.holdDipVolume : set.holdVolume, c.ctx.currentTime, 0.2);
          } catch {
            /* closed */
          }
        },
        get playing() {
          return playing;
        },
      };
    }

    /* ----- the live line to a person (and, on the desk, to the caller) ----- */

    function createLine(opts) {
      const o = opts || {};
      const planner = createJitterPlanner({ targetMs: o.targetMs || set.jitterMs, maxMs: o.maxMs || set.jitterMaxMs });
      const sources = new Set();
      let native16k = true;

      function makeBuffer(samples) {
        const ctx = c.ctx;
        if (native16k) {
          try {
            const b = ctx.createBuffer(1, samples.length, RATE);
            b.getChannelData(0).set(samples);
            return b;
          } catch {
            native16k = false; // older Safari: buffers must be at least 22.05 kHz
          }
        }
        const rate = ctx.sampleRate;
        const n = Math.max(1, Math.round((samples.length * rate) / RATE));
        const outBuf = ctx.createBuffer(1, n, rate);
        const out = outBuf.getChannelData(0);
        for (let i = 0; i < n; i++) {
          const p = (i * RATE) / rate;
          const k = Math.floor(p);
          const a = samples[k] || 0;
          const b = samples[Math.min(k + 1, samples.length - 1)] || 0;
          out[i] = a + (b - a) * (p - k);
        }
        return outBuf;
      }

      return {
        push(data) {
          const f = unpackUpFrame(data);
          if (!f || !c.ctx) return;
          c.stats.lineIn += 1;
          const buffer = makeBuffer(pcm16ToFloat32(f.pcm));
          const at = planner.place(c.ctx.currentTime, buffer.duration);
          if (at === null) {
            c.stats.lineDropped += 1;
            return;
          }
          const src = c.ctx.createBufferSource();
          src.buffer = buffer;
          src.connect(c.lineGain);
          sources.add(src);
          src.onended = () => {
            sources.delete(src);
            try {
              src.disconnect();
            } catch {
              /* gone */
            }
          };
          src.start(at);
        },
        stop() {
          planner.reset();
          for (const s of sources) {
            try {
              s.onended = null;
              s.stop();
              s.disconnect();
            } catch {
              /* already stopped */
            }
          }
          sources.clear();
        },
        /** Resolves once what is queued has played (at most `ms`). */
        drain(ms) {
          const left = c.ctx ? planner.ahead(c.ctx.currentTime) * 1000 : 0;
          return new Promise((resolve) => setTimeout(resolve, Math.min(ms, left + 50)));
        },
        stats: planner.stats,
      };
    }

    /* ----- listening with the browser's own recognition, when the server cannot ----- */

    function createRecognizer() {
      const Recognition = root.SpeechRecognition || root.webkitSpeechRecognition;
      if (!Recognition || !set.recognition) return null;
      let rec = null;
      let wanted = false;
      let broken = false;
      let restart = null;

      function start() {
        wanted = true;
        if (rec || broken || c.finished) return;
        const r = new Recognition();
        rec = r;
        r.lang = LOCALES[lang];
        r.interimResults = true;
        r.continuous = true;
        r.maxAlternatives = 1;
        r.onresult = (event) => {
          let interim = '';
          for (let i = event.resultIndex; i < event.results.length; i++) {
            const res = event.results[i];
            const text = String((res[0] && res[0].transcript) || '').trim();
            if (!text) continue;
            if (res.isFinal) sendText(text);
            else interim += ` ${text}`;
          }
          if (interim.trim()) emit('partial', { type: 'partial', text: interim.trim(), lang, turnSeq: null, local: true });
        };
        r.onerror = (event) => {
          if (['not-allowed', 'service-not-allowed', 'audio-capture', 'language-not-supported'].includes(event.error)) {
            broken = true;
            emit('error', { code: `recognition_${event.error}`, retry: false, fatal: false, message: 'This browser cannot listen here. Type instead.' });
          }
        };
        r.onend = () => {
          if (rec === r) rec = null;
          if (wanted && !broken && !c.finished) restart = setTimeout(start, 300);
        };
        try {
          r.start();
        } catch {
          rec = null;
        }
      }

      function stop() {
        wanted = false;
        clearTimeout(restart);
        const r = rec;
        rec = null;
        if (r) {
          try {
            r.abort();
          } catch {
            /* already stopped */
          }
        }
      }

      return { start, stop };
    }

    function updateRecognition() {
      if (!recognizer) return;
      const want =
        c.ready && !c.finished && c.lane.listen === 'client' && c.state !== 'with_person' && c.state !== 'ended' && !player.active;
      if (want) recognizer.start();
      else recognizer.stop();
    }

    /* ----- ending ----- */

    function releaseAudio() {
      if (doc && doc.removeEventListener) for (const g of GESTURES) doc.removeEventListener(g, onGesture, true);
      try {
        if (root.speechSynthesis) root.speechSynthesis.cancel();
      } catch {
        /* nothing to cancel */
      }
      if (c.ctx && c.ctx.state !== 'closed') {
        const p = c.ctx.close();
        if (p && p.catch) p.catch(() => {});
      }
    }

    /** Every way a call ends comes through here once. */
    function finish(code, reason) {
      if (c.finished) return;
      c.finished = true;
      clearInterval(c.pingTimer);
      clearTimeout(c.hangTimer);
      if (recognizer) recognizer.stop();
      hold.stop();
      line.stop();
      stopMic();
      const d = describeClose(code, reason, { role, ended: c.endInfo });
      if (d.error && d.error.code !== c.lastServerError) emit('error', Object.assign({}, d.error, { fatal: true }));
      if (!c.ready) {
        const e = d.error || errorFor('connection_lost');
        rejectReady(Object.assign(new Error(e.message), { code: e.code, retry: e.retry }));
      }
      const done = () => {
        player.stopAll();
        agentLine.stop();
        releaseAudio();
        const info = { reason: d.reason, caseRef: c.endInfo ? c.endInfo.caseRef : null, code };
        emit('ended', info);
        resolveEnded(info);
      };
      // The agent ended the call: its last words were sent before `ended`; let them play.
      if (role === 'customer' && c.endInfo && !c.hangingUp && code === 1000) Promise.all([player.drain(set.drainMs), agentLine.drain(set.drainMs)]).then(done);
      else done();
    }

    function sendText(text) {
      if (role !== 'customer' || !c.ready || c.finished) return false;
      const t = String(text == null ? '' : text)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, c.limits.maxTextChars || 500);
      return t ? send({ type: 'text', text: t }) : false;
    }

    function hangUp() {
      if (c.finished) return endedPromise;
      c.hangingUp = true;
      player.stopAll();
      if (role === 'customer' && c.ready && isOpen()) {
        send({ type: 'hangup' }); // the server ends the call and closes with 1000
        c.hangTimer = setTimeout(() => {
          closeSocket(1000, 'hangup');
          finish(1000, 'hangup');
        }, set.hangupTimeoutMs);
      } else {
        closeSocket(1000, role === 'desk' ? 'offline' : 'hangup');
        finish(1000, role === 'desk' ? 'offline' : 'hangup');
      }
      return endedPromise;
    }

    const api = {
      get role() {
        return role;
      },
      get lang() {
        return lang;
      },
      get sessionId() {
        return c.sessionId;
      },
      get state() {
        return c.state;
      },
      get lane() {
        return Object.assign({}, c.lane);
      },
      get muted() {
        return c.muted;
      },
      get onCall() {
        return c.onCall;
      },
      get ticketId() {
        return c.ticketId;
      },
      get microphone() {
        return c.micOk;
      },
      get ended() {
        return c.finished;
      },
      /** Resolves with { reason, caseRef, code } when the call is over. */
      whenEnded: endedPromise,
      sendText,
      dtmf(digit) {
        const d = String(digit == null ? '' : digit);
        if (role !== 'customer' || !/^[0-9*#]$/.test(d)) return false;
        return send({ type: 'dtmf', digit: d });
      },
      interrupt() {
        return bargeIn('tap');
      },
      /** The level speech must reach to interrupt the agent now (rises with background noise). */
      get bargeThreshold() {
        return bargeThreshold();
      },
      mute(on) {
        c.muted = on === undefined ? !c.muted : Boolean(on);
        if (c.track) c.track.enabled = !c.muted; // a muted track sends silence, so the line stays up
        if (role === 'customer' && c.ready) send({ type: 'mute', on: c.muted }); // no "are you there?" while muted
        return c.muted;
      },
      hangUp,
      accept(ticketId) {
        if (role !== 'desk' || !ticketId) return false;
        return send({ type: 'accept', ticketId: String(ticketId) });
      },
      end(ticketId) {
        const id = ticketId || c.ticketId;
        if (role !== 'desk' || !id) return false;
        return send({ type: 'end', ticketId: String(id) });
      },
      stats() {
        return Object.assign({}, c.stats, { line: Object.assign({}, line.stats), sentSeq: c.seq });
      },
    };

    if (o.signal) {
      if (o.signal.aborted) hangUp();
      else if (o.signal.addEventListener) o.signal.addEventListener('abort', () => hangUp(), { once: true });
    }

    /* ----- start ----- */

    try {
      const s = await resolveSession(o.session);
      c.sessionId = s.sessionId;
      if (c.finished) throw Object.assign(new Error('The call was cancelled.'), { code: 'hangup' });
      try {
        await openMic();
        c.micOk = true;
      } catch (err) {
        stopMic();
        if (c.finished) throw Object.assign(new Error('The call was cancelled.'), { code: 'hangup' });
        const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
        emit('error', {
          code: 'no_microphone',
          retry: false,
          fatal: false,
          message: denied ? 'Microphone access was refused. Type instead.' : ERRORS.no_microphone[1],
        });
      }
      if (c.finished) throw Object.assign(new Error('The call was cancelled.'), { code: 'hangup' });
      openSocket(s.wsUrl);
    } catch (err) {
      if (!c.finished) {
        // Before the socket: no close code. Report it, then end like any other call.
        c.finished = true;
        clearInterval(c.pingTimer);
        stopMic();
        const e = errorFor(err && err.code ? err.code : 'session_failed');
        if (err && err.message && !ERRORS[err.code]) e.message = err.message;
        emit('error', Object.assign(e, { fatal: true }));
        releaseAudio();
        const info = { reason: e.code, caseRef: null, code: null };
        emit('ended', info);
        resolveEnded(info);
        throw Object.assign(new Error(e.message), { code: e.code, retry: e.retry });
      }
      throw err;
    }
    await readyPromise;
    return api;
  }

  /** What this browser can do, before a call starts. */
  function supported() {
    return {
      socket: typeof root.WebSocket === 'function',
      audio: Boolean(root.AudioContext || root.webkitAudioContext),
      worklet: typeof root.AudioWorkletNode === 'function',
      microphone: Boolean(root.navigator && root.navigator.mediaDevices && root.navigator.mediaDevices.getUserMedia),
      recognition: Boolean(root.SpeechRecognition || root.webkitSpeechRecognition),
      voice: Boolean(root.speechSynthesis),
    };
  }

  return {
    version: PROTOCOL,
    connect,
    supported,
    defaults: DEFAULTS,
    // The pure parts, for tests and for anyone building another client.
    packUpFrame,
    unpackUpFrame,
    unpackAudioChunk,
    joinChunks,
    pcm16ToFloat32,
    createBargeDetector,
    createJitterPlanner,
    createPingWatch,
    describeClose,
    errorFor,
  };
});
