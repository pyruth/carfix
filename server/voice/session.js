'use strict';

/**
 * The voice socket, protocol version 1. contracts/voice-socket.md is the exact
 * protocol; this file implements it.
 *
 *   attach(httpServer, deps)    answers WebSocket upgrades on /v1/session and runs one
 *                               session per socket: a caller's call, or a desk page
 *   createSession(claims)       a session and its token (POST /api/voice/sessions calls this
 *                               after the app's own sign-in checks)
 *   devTokensEnabled()          whether the dev-only inputs of that route are allowed
 *   wsUrlFor(req, wsPath)       ws:// or wss:// on the host a request came to
 *
 * deps (all optional, so tests can fake them):
 *   createConductor(opts)   the dialogue (see stub-conductor.js for the interface); default the stub.
 *                           server/index.js passes call-conductor.js (V1's call.js) by default.
 *   createEars(opts)        streaming speech to text, or null when there is none. Default:
 *                           ./ears-sarvam.js when that file exists and SARVAM_API_KEY is set.
 *                             createEars({ lang, onPartial({text, lang}), onFinal({text, lang}),
 *                                          onSpeechStart(), onSpeechEnd(), onError(err) })
 *                             -> { push(pcm16Buffer, {seq, captureMs}), close() }
 *                           onFinal gives one piece of speech; turn.js merges pieces into turns.
 *                           err.fatal = true means the ears are gone for the rest of the call.
 *   mouth                   { speak({text, lang, promptId, cache}) -> Promise<{audio, mime, cached?, model?} | null>,
 *                             mimes?: ['audio/mpeg'], available?() } or null for no text to speech.
 *                           speak() resolving null means "unavailable now"; throwing is one failure.
 *                           Default: V1's Sarvam voice (speech.js) when SARVAM_API_KEY is set.
 *   queue                   the desk queue (queue.js); default a new one
 *   clock                   { now, setTimeout, clearTimeout }
 *   log                     { info, warn, error }; default console
 *   onCallEvent(callId, {name, data})   every call event (the conductor's and call.timing)
 *   visitorOf(req)          the caller's address, for the dialogue's per-visitor limits;
 *                           default the socket's remote address
 *   budget                  { markSarvamUsedUp() }; default ../budget.js. Ears errors with
 *                           err.creditUsedUp === true mark the speech credit used up for the day.
 *
 * Server listening is capped per call at call.MAX_LISTEN_SEC (as /api/call/stt): the ears
 * close and lane { listen: 'client', reason: 'call_limit' } goes out; the call goes on.
 *   options                 limits and timings; see DEFAULTS
 *
 * Who owns what:
 *   - The conductor sends listening / processing / speaking. The session sends holding,
 *     with_person and ended, which follow the desk queue and the socket.
 *   - Turns reach conductor.onFinal one at a time, in order.
 *   - The conductor gets session.visitor (the caller's address) and desksOnline() (how many
 *     desk users are signed in now) besides the pinned fields.
 *   - Hold: the queue's callback_offer event means "tell the caller we will call back, then
 *     end the call" (no question). handoff_cancel { reason: 'callback' } keeps the ticket
 *     for the desk as a callback; { reason: 'no_desk' } keeps it as missed.
 *   - A `lane` action can only turn things down: browser-voice (or speak: 'client') stops the
 *     server's voice, typing (or listen: 'client') stops its ears, for the rest of the call.
 *   - A second `handoff` while the call already has a ticket updates that ticket (an
 *     urgent one moves up); it never makes a second ticket.
 *   - When a desk accepts, the conductor's onQueue({type:'connected'}) runs first and its
 *     line ("You're connected") is sent; only then does the live line open (with_person).
 *     While a person is on the call, the session drops the conductor's `say` (the person has
 *     the floor) and does not pass the caller's turns to it; the desk gets the transcript.
 *   - Callers' words are never logged here.
 *
 * Edge cases (docs/edge-cases-plan.md, rows 20 to 23; contracts/voice-socket.md section 9):
 *   - Interruptions: a barge_in stops that generation for good; nothing more of it is
 *     sent, and the conductor is told (onPlayback state 'interrupted').
 *   - Long descriptions: no cap on a caller's turn. turn.js keeps merging while words
 *     keep coming; after longTurnMs (CARFIX_LONG_TURN_MS, 40 s) of one turn the
 *     conductor's onLongTurn() says a short backchannel once, at the caller's next
 *     pause; the turn is handed on when they stop. Text past maxTurnChars (1,500) is
 *     trimmed to its first and last parts before it goes to the conductor.
 *     Sarvam's realtime speech to text states no maximum utterance or session length
 *     (checked 13 Dec 2026, https://docs.sarvam.ai/api/api-guides-tutorials/speech-to-text/realtime-streaming):
 *     it closes after 60 s with no audio (1008 inactivity_timeout) and refuses one
 *     audio_input frame over 500 ms (chunk_too_large, not fatal). The only listening cap
 *     is our own per-call budget, call.MAX_LISTEN_SEC, below.
 *   - A dropped line: a signed-in caller's call whose socket drops (not a hang-up) is
 *     kept for resumeMs (2 minutes) when the conductor can pause() and resume(). The
 *     same customer's next socket (a new token) takes it over: `resumed` goes down and
 *     the conductor says "We got cut off …". After resumeMs the conductor ends it
 *     ('abandoned'). Anonymous callers are never kept.
 *   - One live call per customer: a newer call from the same signed-in customer ends
 *     the older socket with ended { reason: 'replaced' } (close 4409 'replaced'); if
 *     the older call could be kept, the newer socket takes it over as above.
 *   - Our side going down (close()): every call ends with ended { reason:
 *     'server_restart' } (close 1001); the conductor saves it as it is, so a call
 *     again soon picks it up (call-conductor.js).
 */

const crypto = require('node:crypto');
const { STATUS_CODES } = require('node:http');
const { WebSocketServer } = require('ws');

const config = require('../config');
const { LANGUAGE_IDS } = require('../phrases');
const token = require('./token');
const { createTurnMerger, trimTurnText } = require('./turn');
const { createQueue, holdTimingsFromEnv } = require('./queue');
const { createBridge } = require('./bridge');
const { createCallTiming } = require('./timing');
const stubConductor = require('./stub-conductor');

const PROTOCOL_VERSION = 1;
const INPUT_FORMAT = 'pcm16/16000';
const LIVE_FORMAT = 'audio/pcm;rate=16000'; // a client that lists this in hello.out can play the native-audio stream
const SESSION_TTL_SECONDS = 5 * 60; // the token only has to be good until the socket opens
const OPEN = 1;
const CONNECTING = 0;

const DEFAULTS = {
  path: '/v1/session',
  helloTimeoutMs: 10_000,
  heartbeatMs: 15_000, // the server pings; a socket silent for a whole beat is closed at the next
  clientPingMs: 10_000, // how often clients should send ping {}
  maxSessions: 200,
  maxPayloadBytes: 64 * 1024, // anything bigger closes the socket (1009)
  maxJsonBytes: 4096,
  maxUpAudioBytes: 3200, // 100 ms of PCM16 mono at 16 kHz, after the 8-byte header
  maxTextChars: 500,
  maxClauseChars: 600,
  maxListenSec: undefined, // seconds of server listening per call; default call.MAX_LISTEN_SEC (MAX_LISTEN_SEC_PER_CALL)
  rateWindowMs: 5000,
  maxMessagesPerWindow: 600, // 120 a second on average: 50 audio frames a second plus room
  maxProtocolErrors: 20,
  audioChunkBytes: 16 * 1024,
  ttsLookahead: 2, // clauses being made at once: the one being sent and the next
  ttsTimeoutMs: 10_000,
  ttsFailuresBeforeSwitch: 2,
  conductorTimeoutMs: 20_000,
  farVoiceRatio: 0.2, // a voice under a quarter of the caller's own level is someone else
  // Words said over the greeting: dropped (default; live test 13 Dec 2026, random talk over the
  // greeting was answered and confused the caller), or true: kept and answered when it ends.
  holdOverGreeting: /^(1|true|yes|on)$/i.test(String(process.env.CARFIX_HOLD_OVER_GREETING || '')),
  echoGuard: true, // drop the agent's own voice coming back, and talk over the agent that never interrupted it
  silenceMs: [9000, 20000, 35000], // a caller looking up their car's name needs more than 5 s
  mediaGapMs: 3000, // no microphone frames for this long: the line is down, not quiet
  endDrainMs: 8000, // after the conductor ends the call, time allowed to finish sending its last words
  connectLineMs: 4000, // after a desk accepts, time allowed for "You're connected" before the line opens
  bridgeMaxBufferedBytes: 32 * 1024,
  holds: undefined, // turn.js defaults
  resumeMs: 2 * 60 * 1000, // a signed-in caller's dropped call is kept this long for them to call back
  longTurnMs: undefined, // one turn this long gets a backchannel; default speed.longTurnMs (CARFIX_LONG_TURN_MS, 40 s)
  maxTurnChars: 1500, // a merged turn longer than this is trimmed to its first and last parts
};

const CLOSE = {
  normal: 1000,
  goingAway: 1001,
  internal: 1011,
  busy: 1013,
  badMessage: 4400,
  badToken: 4401,
  timeout: 4408,
  inUse: 4409,
  ended: 4410,
  version: 4426,
  tooMany: 4429,
};

const CLIENTS = ['web', 'ios', 'android', 'phone'];
const STATES = new Set(['listening', 'processing', 'speaking', 'holding', 'with_person', 'ended']);
const SESSION_STATES = new Set(['holding', 'with_person', 'ended']);
const LANES = new Set(['cascade', 'native-audio', 'browser-voice', 'typing']);
const SAY_LANES = new Set(['template', 'model', 'native-audio']);
const FILLER_PROMPT = 'v1.thinking_ack'; // call-conductor's fillers ("Okay, one moment.")
const CUSTOMER_ONLY = new Set(['text', 'played', 'barge_in', 'dtmf', 'hangup', 'mute']);
const DESK_ONLY = new Set(['accept', 'end']);

const realClock = { now: () => Date.now(), setTimeout, clearTimeout };

const isU32 = (n) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const isU16 = (n) => Number.isInteger(n) && n >= 0 && n <= 0xffff;
const nonNegative = (n) => (Number.isFinite(n) && n >= 0 ? Math.round(n) : 0);
const tag = (s) => String(s.callId).slice(0, 10);

/* ---------- the gateway ---------- */

function attach(httpServer, deps = {}) {
  const clock = deps.clock || realClock;
  const g = {
    opts: { ...DEFAULTS, ...(deps.options || {}) },
    clock,
    log: deps.log || console,
    // The hold limit (CARFIX_HOLD_MAX_MIN, 20) and the waiting line (CARFIX_HOLD_TICK_SEC, 20).
    queue: deps.queue || createQueue({ clock, timings: holdTimingsFromEnv(), prefer: deps.preferDesks || null }),
    ownQueue: !deps.queue,
    createConductor: deps.createConductor || stubConductor.createConductor,
    // The on-demand agent (server/ondemand/agent.js), for sessions whose claims say mode "ondemand".
    createOnDemand: deps.createOnDemand || null,
    createEars: deps.createEars || defaultEars(deps.log || console),
    mouth: deps.mouth === undefined ? defaultMouth() : deps.mouth,
    onCallEvent: deps.onCallEvent || null,
    visitorOf: deps.visitorOf || ((req) => (req.socket && req.socket.remoteAddress) || 'unknown'),
    budget: deps.budget || require('../budget'), // marks the speech credit used up for the day
    // Speed settings (CARFIX_STT_SILENCE_MS, CARFIX_TURN_HOLD_*, CARFIX_TURN_FAST_ANSWERS,
    // CARFIX_TTS_WARMUP*), read once here.
    speed: deps.speed || speedSettings(process.env, deps.log || console),
  };
  if (!g.opts.holds) g.opts.holds = { short: g.speed.holdShortMs, long: g.speed.holdLongMs };
  // Server listening per call, as /api/call/stt allows (call.MAX_LISTEN_SEC); then the client's own.
  g.opts.maxListenSec = Number.isFinite(g.opts.maxListenSec) ? g.opts.maxListenSec : require('../call').MAX_LISTEN_SEC;
  g.opts.longTurnMs = Number.isFinite(g.opts.longTurnMs) ? g.opts.longTurnMs : g.speed.longTurnMs;
  Object.assign(g, {
    live: new Map(), // callId -> caller session
    parked: new Map(), // customer id -> a dropped call kept for them (see park)
    ended: new Map(), // callId -> when its token expires (ms): a used token cannot start a second call
    desks: new Map(), // desk user -> desk connection
    heartbeat: null,
    closed: false,
  });
  g.wss = new WebSocketServer({ noServer: true, maxPayload: g.opts.maxPayloadBytes, perMessageDeflate: false });

  const onUpgrade = (req, socket, head) => {
    let url = null;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      /* refused below */
    }
    if (!url || url.pathname !== g.opts.path) {
      // Another handler may own this path; refuse only when nobody else listens.
      if (httpServer.listenerCount('upgrade') === 1) refuse(socket, url ? 404 : 400);
      return;
    }
    g.wss.handleUpgrade(req, socket, head, (ws) => admit(g, ws, url.searchParams.get('token'), req));
  };
  httpServer.on('upgrade', onUpgrade);
  const unsubscribe = g.queue.subscribe(() => refreshDesks(g));
  startHeartbeat(g);
  // Voice warm-up: never awaited, never fatal, so start-up is not delayed by it.
  if (g.speed.ttsWarmup && g.mouth) {
    warmUp({ mouth: g.mouth, langs: g.speed.warmupLangs, maxChars: g.speed.warmupMaxChars, log: g.log }).catch((err) =>
      g.log.warn(`[voice] voice warm-up failed: ${err.message}`),
    );
  }

  function close() {
    if (g.closed) return;
    g.closed = true;
    g.clock.clearTimeout(g.heartbeat);
    httpServer.off('upgrade', onUpgrade);
    unsubscribe();
    // Our side is going down: each call is told, and saved as it is (call-conductor.js).
    for (const s of [...g.live.values()]) endCall(g, s, 'server_restart', { code: CLOSE.goingAway });
    for (const p of [...g.parked.values()]) expireParked(g, p, 'server_restart');
    for (const ws of g.wss.clients) ws.close(CLOSE.goingAway, 'server_shutdown');
    if (g.ownQueue) g.queue.close();
    g.wss.close();
  }

  return { close, queue: g.queue, sessions: g.live, parked: g.parked, desks: g.desks, path: g.opts.path, options: { ...g.opts } };
}

function refuse(socket, status) {
  socket.on('error', () => {});
  if (socket.writable) socket.write(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/** Check the token, then start a caller's call or a desk page. */
function admit(g, ws, raw, req) {
  const conn = wrap(g, ws);
  let claims;
  try {
    claims = token.verify(raw);
  } catch (err) {
    const why = err.code === 'expired' ? 'token_expired' : 'bad_token';
    conn.send({ type: 'error', code: why, retry: false });
    return conn.close(CLOSE.badToken, why);
  }
  if (claims.role === 'desk') return startDesk(g, conn, claims);
  const turnAway = (code, why) => {
    conn.send({ type: 'error', code: why, retry: why === 'server_busy' });
    conn.close(code, why);
  };
  if (g.live.has(claims.sid)) return turnAway(CLOSE.inUse, 'session_in_use');
  if (g.ended.has(claims.sid)) return turnAway(CLOSE.ended, 'session_ended');
  if (g.live.size >= g.opts.maxSessions) return turnAway(CLOSE.busy, 'server_busy');
  let visitor = 'unknown';
  try {
    visitor = String(g.visitorOf(req) || 'unknown').slice(0, 64);
  } catch (err) {
    g.log.warn(`[voice] visitorOf failed: ${err.message}`);
  }
  startCaller(g, conn, claims, visitor);
}

function wrap(g, ws) {
  const conn = {
    ws,
    alive: true,
    errors: 0,
    windowStart: g.clock.now(),
    windowCount: 0,
    get open() {
      return ws.readyState === OPEN;
    },
    send(msg) {
      if (ws.readyState === OPEN) ws.send(JSON.stringify(msg));
    },
    sendBinary(buf) {
      if (ws.readyState === OPEN) ws.send(buf, { binary: true });
    },
    close(code, reason) {
      if (ws.readyState === OPEN || ws.readyState === CONNECTING) ws.close(code, reason);
    },
  };
  ws.carfix = conn;
  ws.on('pong', () => {
    conn.alive = true;
  });
  ws.on('error', (err) => g.log.warn(`[voice] socket error: ${err.message}`));
  return conn;
}

/** Every message from either kind of socket passes through here, so no handler can throw out. */
function receive(g, owner, data, isBinary, handlers) {
  const { conn } = owner;
  conn.alive = true;
  if (!withinRate(g, conn)) return conn.close(CLOSE.tooMany, 'too_many_messages');
  try {
    if (isBinary) return handlers.binary(g, owner, data);
    const msg = parse(g, conn, data);
    if (msg) handlers.json(g, owner, msg);
  } catch (err) {
    g.log.error(`[voice] a message handler failed: ${err.stack || err}`);
    conn.send({ type: 'error', code: 'internal', retry: true });
  }
}

function withinRate(g, conn) {
  const now = g.clock.now();
  if (now - conn.windowStart >= g.opts.rateWindowMs) {
    conn.windowStart = now;
    conn.windowCount = 0;
  }
  conn.windowCount += 1;
  return conn.windowCount <= g.opts.maxMessagesPerWindow;
}

function parse(g, conn, data) {
  if (data.length > g.opts.maxJsonBytes) return protocolError(g, conn, 'too_large');
  let msg;
  try {
    msg = JSON.parse(data.toString('utf8'));
  } catch {
    return protocolError(g, conn, 'bad_json');
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') return protocolError(g, conn, 'bad_message');
  return msg;
}

/** Tell the client what was wrong; too many mistakes close the socket. */
function protocolError(g, conn, code) {
  conn.errors += 1;
  conn.send({ type: 'error', code, retry: false });
  if (conn.errors > g.opts.maxProtocolErrors) conn.close(CLOSE.badMessage, 'protocol_error');
  return null;
}

/** [seq u32][captureMs u32][PCM16], little-endian; null if it is not that. */
function readUpFrame(buf, maxPcmBytes) {
  if (!Buffer.isBuffer(buf) || buf.length < 10 || buf.length > 8 + maxPcmBytes || (buf.length - 8) % 2) return null;
  return { seq: buf.readUInt32LE(0), captureMs: buf.readUInt32LE(4), pcm: buf.subarray(8) };
}

const limitsFor = (g) => ({
  maxAudioFrameBytes: 8 + g.opts.maxUpAudioBytes,
  maxMessageBytes: g.opts.maxJsonBytes,
  maxTextChars: g.opts.maxTextChars,
  audioChunkBytes: g.opts.audioChunkBytes,
  pingEveryMs: g.opts.clientPingMs,
});

function startHeartbeat(g) {
  const beat = () => {
    for (const ws of g.wss.clients) {
      const conn = ws.carfix;
      if (!conn) continue;
      if (!conn.alive) {
        ws.terminate(); // its close handler ends the call
        continue;
      }
      conn.alive = false;
      try {
        ws.ping();
      } catch {
        /* closing anyway */
      }
    }
    schedule();
  };
  const schedule = () => {
    if (g.closed) return;
    g.heartbeat = g.clock.setTimeout(beat, g.opts.heartbeatMs);
    if (g.heartbeat && typeof g.heartbeat.unref === 'function') g.heartbeat.unref();
  };
  schedule();
}

/** Promise.race against the injected clock. ms = 0 means no limit. */
function withTimeout(clock, promise, ms) {
  if (!ms) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = clock.setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clock.clearTimeout(timer));
}

/* ---------- a caller's call ---------- */

const CALLER_HANDLERS = { json: onCallerMessage, binary: onCallerAudio };

function startCaller(g, conn, claims, visitor = 'unknown') {
  const s = {
    conn,
    claims,
    visitor,
    callId: claims.sid,
    lang: claims.lang,
    phase: 'hello', // hello -> agent -> holding -> connecting -> with_person -> ... -> ended
    closing: false,
    hangingUp: false,
    hello: null,
    state: null,
    lane: { listen: 'client', speak: 'client' },
    conductor: null,
    started: false,
    conductorEnded: false,
    endInfo: null,
    ears: null,
    merger: null,
    timing: null,
    turnSeq: 1, // the turn being heard now
    turns: Promise.resolve(),
    processing: 0,
    turnGenFloor: 0, // the newest genId when the latest turn was handed on
    gen: 0, // the newest genId sent
    stoppedGen: 0, // nothing at or below this genId is sent
    speech: null,
    unplayed: new Set(), // clauses of the newest genId not yet played to the end
    ttsFailures: 0,
    userSpeaking: false,
    muted: false,
    agentSaid: [], // { words, at }: what the agent said lately, to spot its own voice coming back
    agentQuietAt: 0, // when the agent's voice last stopped playing
    startedOverAgent: false, // this speech began while the agent was talking
    startedOverFiller: false, // ...and all it was saying was a filler ("Okay, one moment.")
    fillerClauses: new Set(), // clause ids of the current generation that are fillers
    fillerWords: new Set(), // the words of those fillers: the only echo a caller's word over a filler can be
    bargedAt: 0, // when the caller last interrupted the agent
    greetingGen: 0, // the genId of the greeting (talking over it never stops it; what is said is kept)
    startedOverGreeting: false,
    heldOverGreeting: [], // what the caller said over the greeting, handed on when it ends
    speechStartedAt: 0,
    speechPeak: 0, // the loudest frame of the speech now (RMS, 0..32767)
    voicePeaks: [], // the caller's own speech level on accepted turns, to tell a far-off TV from them
    heardWords: false, // a partial or final with words since the speech began
    faintCount: 0,
    farCount: 0,
    levels: [], // { at, rms } of the last 2 s of microphone frames
    lastVoiceAt: null,
    lastAudioAt: 0,
    lastSeq: -1,
    listenedSec: 0, // audio sent to the paid speech to text on this call
    usage: { earsSec: 0, spoken: {} }, // for the conductor's cost (onUsage): every second sent to the ears, letters spoken per voice model
    silence: null,
    silenceLevel: 0,
    mediaWarned: false,
    ticket: null,
    holdState: null,
    desk: null,
    bridge: null,
    helloTimer: null,
    link: null, // { s, parked }: where the conductor's actions go (moves with a resumed call)
    turnOpenedAt: null, // when the turn being heard began (a long description)
    longTimer: null,
    longDue: false,
    longSaid: false,
  };
  g.live.set(s.callId, s);
  s.helloTimer = g.clock.setTimeout(() => {
    if (s.phase === 'hello') endCall(g, s, 'no_hello', { code: CLOSE.timeout, closeReason: 'hello_timeout' });
  }, g.opts.helloTimeoutMs);
  conn.ws.on('message', (data, isBinary) => receive(g, s, data, isBinary, CALLER_HANDLERS));
  conn.ws.on('close', (code) => {
    if (s.phase === 'ended') return;
    const reason = s.hangingUp || code === CLOSE.normal || code === CLOSE.goingAway ? 'hangup' : 'connection_lost';
    if (reason === 'connection_lost' && canPark(g, s)) return park(g, s, 'connection_lost');
    return endCall(g, s, reason, { closed: true });
  });
}

function onCallerMessage(g, s, msg) {
  if (msg.type === 'ping') return s.conn.send({ type: 'pong' });
  if (s.phase === 'ended') return null;
  if (msg.type === 'hello') return onCallerHello(g, s, msg);
  if (s.phase === 'hello') return protocolError(g, s.conn, 'hello_required');
  if (msg.type === 'hangup') return void hangUp(g, s).catch((err) => g.log.error(`[voice] ${tag(s)} hang up failed: ${err.stack || err}`));
  if (msg.type === 'played') return onPlayed(g, s, msg);
  if (s.closing) return null; // the last words are being sent; nothing new starts
  if (msg.type === 'text') return onText(g, s, msg);
  if (msg.type === 'barge_in') return onBargeIn(g, s, msg);
  if (msg.type === 'dtmf') return onDtmf(g, s, msg);
  if (msg.type === 'mute') return onMute(g, s, msg);
  return protocolError(g, s.conn, DESK_ONLY.has(msg.type) ? 'wrong_role' : 'unknown_type');
}

function onCallerHello(g, s, msg) {
  if (s.phase !== 'hello') return protocolError(g, s.conn, 'already_started');
  g.clock.clearTimeout(s.helloTimer);
  if (msg.v !== PROTOCOL_VERSION) {
    s.conn.send({ type: 'error', code: 'unsupported_version', retry: false });
    return endCall(g, s, 'unsupported_version', { code: CLOSE.version });
  }
  s.hello = {
    client: CLIENTS.includes(msg.client) ? msg.client : 'web',
    in: typeof msg.in === 'string' ? msg.in.trim().toLowerCase() : INPUT_FORMAT,
    out: playable(msg.out),
    echoCancel: msg.echoCancel !== false,
  };
  // The developer panel: only when the server allows it (CARFIX_DEV_PANEL) and the page asks (?dev=1).
  s.dev = Boolean(config.devPanel && msg.dev === true);
  s.devStart = g.clock.now();
  if (s.dev) dev(g, s, 'dev.setup', devSetup(g, s));
  s.phase = 'agent';
  s.merger = createTurnMerger({
    clock: g.clock,
    holds: g.opts.holds,
    fastAnswers: g.speed.fastAnswers,
    // "Creta" to "Which car is it?" is a whole answer: the short hold, not the long one.
    isWhole: (text) => Boolean(s.conductor && typeof s.conductor.isCompleteAnswer === 'function' && s.conductor.isCompleteAnswer(text)),
    onTurn: (turn) => onMergedTurn(g, s, turn),
  });
  s.timing = createCallTiming({ callId: s.callId, clock: g.clock, emit: (data) => callEvent(g, s, 'call.timing', data) });
  // A native-audio dialogue (createConductor.nativeAudio) hears the caller itself: no ears.
  s.native = Boolean(g.createConductor.nativeAudio) && s.hello.in === INPUT_FORMAT && s.hello.out.includes(LIVE_FORMAT);
  if (s.hello.in === INPUT_FORMAT && !s.native) s.ears = openEars(g, s);
  s.lane.listen = s.ears || s.native ? 'server' : 'client';
  s.lane.speak = mouthFits(g.mouth, s.hello.out) ? 'server' : 'client';
  s.conn.send({
    type: 'ready',
    v: PROTOCOL_VERSION,
    sessionId: s.callId,
    callId: s.callId,
    role: 'customer',
    lang: s.lang,
    direction: s.claims.direction,
    limits: limitsFor(g),
  });
  sendLane(s, startReason(g, s));
  if (s.hello.in !== INPUT_FORMAT) s.conn.send({ type: 'error', code: 'unsupported_input', retry: false });
  const key = customerKey(s.claims);
  const tookOver = key ? replaceOlder(g, s, key) : false;
  const kept = key ? g.parked.get(key) : null;
  if (kept && s.claims.direction !== 'outbound') return resumeCall(g, s, kept, tookOver ? 'other_device' : 'connection_lost');
  return startConductor(g, s);
}

/* ---------- one live call per customer, and a dropped line ---------- */

/** The signed-in customer a call belongs to; null for an anonymous caller (never kept, never replaced). */
function customerKey(claims) {
  const sub = claims && claims.role === 'customer' && typeof claims.sub === 'string' ? claims.sub : '';
  return sub && !sub.startsWith('anon-') ? sub : null;
}

/**
 * A newer call from the same customer: the older socket hears ended { reason:
 * 'replaced' } and closes (4409). Its call is kept for the newer socket when it can
 * be (returns true), else ended.
 */
function replaceOlder(g, s, key) {
  let kept = false;
  for (const older of [...g.live.values()]) {
    if (older === s || customerKey(older.claims) !== key) continue;
    g.log.info(`[voice] ${tag(older)} replaced by a newer call from the same customer`);
    if (s.claims.direction !== 'outbound' && canPark(g, older)) {
      older.conn.send({ type: 'state', value: 'ended' });
      older.conn.send({ type: 'ended', reason: 'replaced', caseRef: null });
      park(g, older, 'replaced');
      older.conn.close(CLOSE.inUse, 'replaced');
      kept = true;
    } else {
      endCall(g, older, 'replaced', { code: CLOSE.inUse, closeReason: 'replaced' });
    }
  }
  return kept;
}

/** A call can be kept for its caller when it is with the agent and the conductor can pause and resume. */
function canPark(g, s) {
  const c = s.conductor;
  return Boolean(
    !g.closed &&
      g.opts.resumeMs > 0 &&
      s.phase === 'agent' &&
      s.started &&
      !s.closing &&
      s.link &&
      c &&
      typeof c.pause === 'function' &&
      typeof c.resume === 'function' &&
      customerKey(s.claims) &&
      s.claims.direction !== 'outbound',
  );
}

/** The socket is gone but the call is kept for resumeMs; the conductor is paused. */
function park(g, s, why) {
  const key = customerKey(s.claims);
  const before = g.parked.get(key);
  if (before) expireParked(g, before, 'replaced');
  s.phase = 'ended';
  s.closing = true;
  g.clock.clearTimeout(s.helloTimer);
  stopSilence(g, s);
  closeTurn(g, s);
  g.live.delete(s.callId);
  rememberEnded(g, s.claims);
  if (s.merger) s.merger.cancel();
  closeEars(g, s);
  if (s.timing) s.timing.finish();
  const p = { key, s, conductor: s.conductor, link: s.link, parkedAt: g.clock.now(), timer: null };
  s.link.parked = p;
  p.timer = g.clock.setTimeout(() => expireParked(g, p, 'abandoned'), g.opts.resumeMs);
  g.parked.set(key, p);
  g.log.info(`[voice] ${tag(s)} line dropped (${why}): the call is kept ${Math.round(g.opts.resumeMs / 1000)} s`);
  callEvent(g, s, 'call.parked', { reason: why, resumeMs: g.opts.resumeMs });
  run(g, s, 'pause', [{ reason: why }]);
}

/** A kept call's time is up (or it ended by itself, or the server is going down). */
function expireParked(g, p, reason) {
  if (g.parked.get(p.key) !== p) return;
  g.parked.delete(p.key);
  g.clock.clearTimeout(p.timer);
  p.link.parked = null;
  p.link.s = p.s; // its actions go nowhere now (the old session is over)
  if (!reason) return;
  callEvent(g, p.s, 'call.drop_ended', { reason });
  run(g, p.s, 'end', [reason], g.opts.conductorTimeoutMs);
}

/** What the conductor does while nobody is on the line: only an ending or a handoff matters. */
function onParkedAction(g, p, a) {
  if (!a || typeof a !== 'object') return;
  if (a.type === 'event') return callEvent(g, p.s, a.name, a.data);
  if (a.type === 'ended') return expireParked(g, p, null); // it ended by itself (a booking made just before the drop)
  // A handoff with nobody on the line: the call ends; the desk sees it in the calls list.
  if (a.type === 'handoff') return expireParked(g, p, 'connection_lost');
  return null;
}

/** The same customer is back: this socket takes over the kept call. */
function resumeCall(g, s, p, from) {
  g.parked.delete(p.key);
  g.clock.clearTimeout(p.timer);
  s.conductor = p.conductor;
  s.link = p.link;
  p.link.s = s;
  p.link.parked = null;
  g.log.info(`[voice] ${tag(s)} resumes ${tag(p.s)} (${from}) after ${Math.round((g.clock.now() - p.parkedAt) / 1000)} s`);
  return run(g, s, 'resume', [{ from }], g.opts.conductorTimeoutMs).then(() => {
    s.started = true;
    updateSilence(g, s);
  });
}

/* ---------- a long description ---------- */

function openTurn(g, s) {
  if (s.turnOpenedAt !== null) return;
  s.turnOpenedAt = g.clock.now();
  s.longDue = false;
  s.longSaid = false;
  if (s.longTimer) g.clock.clearTimeout(s.longTimer);
  s.longTimer = g.opts.longTurnMs > 0 ? g.clock.setTimeout(() => longTurnDue(g, s), g.opts.longTurnMs) : null;
}

function closeTurn(g, s) {
  if (s.longTimer) g.clock.clearTimeout(s.longTimer);
  s.longTimer = null;
  s.turnOpenedAt = null;
  s.longDue = false;
}

function longTurnDue(g, s) {
  s.longTimer = null;
  if (s.phase !== 'agent' || !(s.userSpeaking || s.merger.peek())) {
    s.turnOpenedAt = null; // nothing came of it (a noise)
    return;
  }
  s.longDue = true;
  if (!s.userSpeaking) sayStillListening(g, s); // a pause right now; else at the next one
}

/** "Okay, I'm listening.", once per turn, at a pause: the caller's turn goes on. */
function sayStillListening(g, s) {
  if (!s.longDue || s.longSaid) return;
  s.longDue = false;
  s.longSaid = true;
  if (s.phase !== 'agent' || s.closing) return;
  callEvent(g, s, 'call.long_turn', { ms: g.clock.now() - s.turnOpenedAt, turnSeq: s.turnSeq });
  run(g, s, 'onLongTurn', [{ ms: g.clock.now() - s.turnOpenedAt, turnSeq: s.turnSeq }]);
}

/** The mime types a client says it can play, tidied; MP3 if it says nothing. */
function playable(out) {
  const list = (Array.isArray(out) ? out : [])
    .filter((m) => typeof m === 'string')
    .map((m) => m.toLowerCase().replace(/\s+/g, ''))
    .map((m) => (m === 'audio/mp3' || m === 'mp3' ? 'audio/mpeg' : m));
  return list.length ? list : ['audio/mpeg'];
}

function mouthFits(mouth, out) {
  if (!mouth || typeof mouth.speak !== 'function') return false;
  if (typeof mouth.available === 'function' && !mouth.available()) return false;
  return !Array.isArray(mouth.mimes) || mouth.mimes.some((m) => out.includes(m.toLowerCase()));
}

function startReason(g, s) {
  if (s.lane.speak === 'client') {
    if (!g.mouth) return 'no_tts';
    return typeof g.mouth.available === 'function' && !g.mouth.available() ? 'tts_unavailable' : 'client_cannot_play';
  }
  if (s.lane.listen === 'client') return s.hello.in === INPUT_FORMAT ? 'no_stt' : 'unsupported_input';
  return 'ok';
}

const laneValue = (lane) => (lane.speak === 'client' ? 'browser-voice' : lane.listen === 'client' ? 'typing' : 'cascade');

function sendLane(s, reason, value = laneValue(s.lane)) {
  s.conn.send({ type: 'lane', value, reason: reason || null, listen: s.lane.listen, speak: s.lane.speak });
}

function startConductor(g, s) {
  // Actions go through the link, so a call taken over by a newer socket speaks there.
  const link = { s, parked: null };
  s.link = link;
  try {
    // A call from the on-demand page (/go): the on-demand agent for claims.jobId.
    const ondemand = s.claims.mode === 'ondemand';
    const create = ondemand ? g.createOnDemand || require('../ondemand/agent').createConductor : g.createConductor;
    s.conductor = create({
      callId: s.callId,
      session: {
        role: 'customer',
        customerId: s.claims.sub,
        phone: s.claims.phone || null,
        lang: s.lang,
        direction: s.claims.direction,
        visitId: s.claims.visitId || null,
        visitor: s.visitor,
        ...(ondemand ? { mode: 'ondemand', jobId: s.claims.jobId || null, listen: s.lane.listen } : {}),
        nativeAudio: Boolean(s.native),
      },
      clock: g.clock,
      emit: (action) => (link.parked ? onParkedAction(g, link.parked, action) : onAction(g, link.s, action)),
      desksOnline: () => g.queue.desksOnline(), // so nobody is told "connecting you" when nobody is there
    });
  } catch (err) {
    g.log.error(`[voice] ${tag(s)} the conductor did not start: ${err.stack || err}`);
    s.conn.send({ type: 'error', code: 'conductor_unavailable', retry: true });
    return endCall(g, s, 'conductor_unavailable', { code: CLOSE.internal });
  }
  return run(g, s, 'start', [], g.opts.conductorTimeoutMs).then(() => {
    s.started = true;
    updateSilence(g, s);
  });
}

/** Call a conductor method; a failure is logged and reported, never thrown. */
async function run(g, s, method, args = [], timeoutMs = 0) {
  const c = s.conductor;
  if (!c || typeof c[method] !== 'function') return;
  // Before the call ends, what it used of the paid voice services (the on-demand call summary's cost).
  if (method === 'end' && typeof c.onUsage === 'function' && !s.usageSent) {
    s.usageSent = true;
    try {
      c.onUsage({ listenSec: Math.round(s.usage.earsSec * 10) / 10, spoken: { ...s.usage.spoken } });
    } catch (err) {
      g.log.warn(`[voice] ${tag(s)} conductor.onUsage failed: ${err.message}`);
    }
  }
  try {
    await withTimeout(g.clock, (async () => c[method](...args))(), timeoutMs);
  } catch (err) {
    g.log.error(`[voice] ${tag(s)} conductor.${method} failed: ${err.message}`);
    if (s.phase !== 'ended') s.conn.send({ type: 'error', code: 'conductor_error', retry: true });
  }
}

/* ---------- hearing the caller ---------- */

function openEars(g, s) {
  // Callbacks never run after the call ends, and never throw back into the ears.
  const live = (fn) => (...args) => {
    if (s.phase === 'ended') return;
    try {
      fn(...args);
    } catch (err) {
      g.log.error(`[voice] ${tag(s)} speech to text callback failed: ${err.stack || err}`);
    }
  };
  try {
    return (
      g.createEars({
        lang: s.lang,
        silenceMs: g.speed.sttSilenceMs, // the end-of-speech silence the ears ask the provider for
        onPartial: live((x) => onEarsPartial(g, s, x)),
        onFinal: live((x) => onEarsFinal(g, s, x)),
        onSpeechStart: live(() => onSpeechStart(g, s)),
        onSpeechEnd: live(() => onSpeechEnd(g, s)),
        onError: live((err) => onEarsError(g, s, err)),
      }) || null
    );
  } catch (err) {
    g.log.warn(`[voice] ${tag(s)} speech to text did not start: ${err.message}`);
    return null;
  }
}

function closeEars(g, s) {
  if (!s.ears) return;
  try {
    s.ears.close();
  } catch (err) {
    g.log.warn(`[voice] ${tag(s)} closing speech to text failed: ${err.message}`);
  }
  s.ears = null;
}

const heard = (x, lang) =>
  typeof x === 'string' ? { text: x.trim(), lang } : { text: String((x && x.text) || '').trim(), lang: (x && x.lang) || lang };

function onCallerAudio(g, s, data) {
  if (s.phase === 'hello' || s.phase === 'ended') return null; // audio before hello is dropped
  const frame = readUpFrame(data, g.opts.maxUpAudioBytes);
  if (!frame) return protocolError(g, s.conn, 'bad_frame');
  // A late or repeated frame is dropped; a big jump back is a client that restarted its count.
  if (frame.seq <= s.lastSeq && s.lastSeq - frame.seq < 50) return null;
  s.lastSeq = frame.seq;
  s.lastAudioAt = g.clock.now();
  if (s.bridge) s.bridge.fromCustomer(data);
  if (s.native) return liveAudioIn(g, s, frame.pcm);
  if (s.ears) {
    s.usage.earsSec += frame.pcm.length / 32000; // 16 kHz, 16-bit mono
    try {
      s.ears.push(frame.pcm, { seq: frame.seq, captureMs: frame.captureMs });
    } catch (err) {
      onEarsError(g, s, err);
    }
    const rms = frameRms(frame.pcm);
    // Loudness of the last 2 s, so a short word is measured whole even though speech to text
    // reports its start late ("Yes" was taken for a far-off voice on 13 Dec).
    s.levels.push({ at: g.clock.now(), rms });
    while (s.levels.length && g.clock.now() - s.levels[0].at > 2000) s.levels.shift();
    if (s.userSpeaking && rms > s.speechPeak) s.speechPeak = rms;
    // Only speech counts toward the per-call listening budget, not silence or the agent's own voice (gap 2).
    if (s.userSpeaking || (rms > VOICED_RMS && !(g.opts.echoGuard && agentAudible(g, s)))) countListening(g, s, frame.pcm.length);
  }
  return null;
}

/**
 * Server listening is paid by the second, so each call gets what /api/call/stt
 * allows (call.MAX_LISTEN_SEC). Then the ears close and the client listens with its
 * own recognition, or the caller types; the call (and a place in the queue) goes on.
 */
function countListening(g, s, pcmBytes) {
  s.listenedSec += pcmBytes / 32000; // 16 kHz, 16-bit mono
  if (s.listenedSec < g.opts.maxListenSec || !s.ears) return;
  g.log.info(`[voice] ${tag(s)} listened ${Math.round(s.listenedSec)} s: the server stops listening for this call`);
  closeEars(g, s);
  s.lane.listen = 'client';
  s.merger.flush(); // what was heard so far is the turn: no more pieces will come
  sendLane(s, 'call_limit');
}

function onEarsPartial(g, s, x) {
  const { text, lang } = heard(x, s.lang);
  if (!text) return;
  s.heardWords = true;
  const held = s.merger.peek();
  const msg = { type: 'partial', text: held ? `${held.text} ${text}` : text, lang, turnSeq: s.turnSeq };
  s.conn.send(msg);
  toDesk(s, msg);
  openTurn(g, s);
  s.merger.activity(); // words are still coming: a long description keeps merging
  callerActive(g, s);
  if (!personHasFloor(s)) run(g, s, 'onPartial', [{ text: msg.text, lang, turnSeq: msg.turnSeq }]);
}

function onEarsFinal(g, s, x) {
  const heardNow = heard(x, s.lang);
  if (heardNow.text) s.heardWords = true;
  let echo = heardNow.text ? echoReason(g, s, heardNow.text) : null;
  if (echo === 'after_greeting') {
    if (g.opts.holdOverGreeting) {
      // Said over the greeting: kept, and handed on the moment the greeting ends (gap 1).
      s.heldOverGreeting.push(x);
      return;
    }
    echo = 'over_greeting'; // dropped: the caller answers the greeting's question after it
  }
  if (!echo && heardNow.text) echo = farVoice(g, s);
  if (echo) {
    // The agent's own voice through the caller's speaker, or talk in the room while the
    // agent spoke: never a turn. The words still show on the desk screen as ignored.
    callEvent(g, s, 'call.turn.ignored', { reason: echo, chars: heardNow.text.length });
    toDesk(s, { type: 'ignored', text: heardNow.text, reason: echo });
    return;
  }
  const { text, lang } = heardNow;
  if (s.dev && text) dev(g, s, 'stt.final', { provider: (s.ears && s.ears.provider) || s.earsProvider || 'sarvam', afterVoiceStopMs: s.lastVoiceAt ? g.clock.now() - s.lastVoiceAt : null, lang, words: text.split(/\s+/).length, text });
  s.merger.segment(text, lang);
  if (!text) return;
  const held = s.merger.peek();
  const msg = { type: 'final', text: held ? held.text : text, lang, turnSeq: s.turnSeq, source: 'stt' };
  s.conn.send(msg);
  toDesk(s, msg);
  if (held) openTurn(g, s);
  callerActive(g, s);
}

function onSpeechStart(g, s) {
  s.userSpeaking = true;
  // Over the agent, or just after the caller cut it off (the speech that did the cutting).
  s.startedOverAgent = agentAudible(g, s) || (s.bargedAt > 0 && g.clock.now() - s.bargedAt < 1500);
  s.startedOverFiller = s.startedOverAgent && onlyFillerAudible(s);
  s.startedOverGreeting = s.startedOverAgent && s.unplayed.size > 0 && s.gen === s.greetingGen;
  s.speechStartedAt = g.clock.now();
  s.speechPeak = 0;
  s.heardWords = false;
  // Nothing held and the last voice long gone: this speech starts a new turn. A breath
  // in the middle of a description (no final yet) keeps the turn's clock running.
  const quietFor = s.lastVoiceAt === null ? Infinity : g.clock.now() - s.lastVoiceAt;
  if (!s.merger.peek() && quietFor > (g.opts.holds.long ?? 1400)) {
    closeTurn(g, s);
    openTurn(g, s);
  }
  s.merger.speechStart();
  callerActive(g, s);
}

function onSpeechEnd(g, s) {
  s.userSpeaking = false;
  checkFaint(g, s);
  s.lastVoiceAt = g.clock.now();
  s.merger.speechEnd();
  sayStillListening(g, s); // only when a long turn is due one
  callerActive(g, s);
}

function onEarsError(g, s, err) {
  g.log.warn(`[voice] ${tag(s)} speech to text: ${(err && err.message) || err}`);
  // The provider's credit ran out: no paid speech for anyone today, as the V1 routes do.
  const usedUp = Boolean(err && err.creditUsedUp === true);
  if (usedUp) {
    try {
      g.budget.markSarvamUsedUp();
    } catch (e) {
      g.log.error(`[voice] marking the speech credit used up failed: ${e.message}`);
    }
  }
  // The on-demand agent counts these for its call summary (and puts the options on screen while picking).
  if (s.conductor && typeof s.conductor.onSttFailure === 'function') run(g, s, 'onSttFailure', [{ fatal: Boolean(err && (err.fatal || usedUp)) }]);
  if (!(err && (err.fatal || usedUp))) return s.conn.send({ type: 'error', code: 'stt_error', retry: true });
  if (!s.ears && s.lane.listen === 'client') return null; // already off
  closeEars(g, s);
  s.lane.listen = 'client';
  s.conn.send({ type: 'error', code: 'stt_unavailable', retry: false });
  return sendLane(s, usedUp ? 'credits_used' : 'stt_failed');
}

/* ---------- turns ---------- */

/** A person from the desk is joining or on the line: the agent stays out. */
const personHasFloor = (s) => s.phase === 'connecting' || s.phase === 'with_person';

function onMergedTurn(g, s, turn) {
  const turnSeq = s.turnSeq++;
  closeTurn(g, s);
  if (personHasFloor(s) || s.phase === 'ended' || s.closing) return; // the person is listening, or the call is over
  // No cap on how long a caller talks; only the text handed on is trimmed, past maxTurnChars.
  const text = trimTurnText(turn.text, g.opts.maxTurnChars);
  if (text.length < turn.text.length) callEvent(g, s, 'call.turn.trimmed', { chars: turn.text.length, kept: text.length, turnSeq });
  handOn(g, s, { text, lang: turn.lang || s.lang, turnSeq, source: 'stt' }, s.lastVoiceAt);
}

function onText(g, s, msg) {
  const text = typeof msg.text === 'string' ? msg.text.replace(/\s+/g, ' ').trim().slice(0, g.opts.maxTextChars) : '';
  if (!text) return protocolError(g, s.conn, 'bad_text');
  s.merger.flush(); // a spoken turn still on hold goes first
  const turnSeq = s.turnSeq++;
  const final = { type: 'final', text, lang: s.lang, turnSeq, source: 'typed' };
  s.conn.send(final);
  toDesk(s, final);
  closeTurn(g, s);
  callerActive(g, s);
  if (!personHasFloor(s)) handOn(g, s, { text, lang: s.lang, turnSeq, source: 'typed' }, null);
  return null;
}

function onDtmf(g, s, msg) {
  const digit = String(msg.digit == null ? '' : msg.digit);
  if (!/^[0-9*#]$/.test(digit)) return protocolError(g, s.conn, 'bad_dtmf');
  callerActive(g, s);
  if (personHasFloor(s)) return null;
  if (s.conductor && typeof s.conductor.onDtmf === 'function') return run(g, s, 'onDtmf', [{ digit }]);
  s.merger.flush();
  const turnSeq = s.turnSeq++;
  return handOn(g, s, { text: digit, lang: s.lang, turnSeq, source: 'typed', dtmf: true }, null);
}

/** Give a finished turn to the conductor, after any turn still being handled. */
function handOn(g, s, turn, lastVoiceAt) {
  s.lastVoiceAt = null;
  s.timing.startTurn(turn.turnSeq, { lastVoiceAt, finalAt: g.clock.now() });
  s.turnGenFloor = s.gen;
  s.processing += 1;
  updateSilence(g, s);
  s.turns = s.turns.then(async () => {
    if (s.phase !== 'ended') {
      await run(g, s, 'onFinal', [turn], g.opts.conductorTimeoutMs);
      if (s.timing.open === turn.turnSeq) s.timing.mark('conductorDone');
    }
    s.processing -= 1;
    updateSilence(g, s);
  });
}

/* ---------- playback reports ---------- */

function onPlayed(g, s, msg) {
  if (!isU32(msg.genId) || !isU16(msg.clauseId) || !['started', 'ended'].includes(msg.state)) {
    return protocolError(g, s.conn, 'bad_played');
  }
  if (msg.state === 'started' && msg.genId > s.turnGenFloor) s.timing.mark('playedStarted');
  if (msg.state === 'ended' && msg.genId === s.gen) {
    s.unplayed.delete(msg.clauseId);
    if (!s.unplayed.size) {
      s.agentQuietAt = g.clock.now();
      if (msg.genId === s.greetingGen) releaseHeldOverGreeting(g, s);
    }
    updateSilence(g, s);
  }
  return run(g, s, 'onPlayback', [{ genId: msg.genId, clauseId: msg.clauseId, state: msg.state, playedMs: nonNegative(msg.playedMs) }]);
}

function onBargeIn(g, s, msg) {
  if (!isU32(msg.genId) || !isU16(msg.clauseId)) return protocolError(g, s.conn, 'bad_barge_in');
  s.bargedAt = g.clock.now(); // a real interruption: what the caller says now counts
  stopSpeech(s, Math.min(msg.genId, s.gen)); // the client already stopped: send nothing more of it
  callerActive(g, s);
  return run(g, s, 'onPlayback', [{ genId: msg.genId, clauseId: msg.clauseId, state: 'interrupted', playedMs: nonNegative(msg.playedMs) }]);
}

function stopSpeech(s, genId) {
  if (genId > s.stoppedGen) s.stoppedGen = genId;
  if (genId >= s.gen) s.unplayed.clear();
  s.agentQuietAt = Date.now();
}

/* ---------- the agent's own voice coming back ---------- */
// Browsers cancel most echo, but not all: laptop speakers leak the agent's voice into the
// microphone, speech to text writes it down, and the agent would answer itself.

const ECHO_MEMORY_MS = 30_000;
const wordsOf = (text) =>
  String(text || '')
    .toLowerCase()
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 || /\p{N}/u.test(w));

function rememberSaid(g, s, text) {
  const now = g.clock.now();
  s.agentSaid = s.agentSaid.filter((x) => now - x.at < ECHO_MEMORY_MS);
  s.agentSaid.push({ words: new Set(wordsOf(text)), at: now });
}

/** The agent's voice is playing (the client has not reported its last clause ended). Not after: quick answers count. */
const agentAudible = (g, s) => s.unplayed.size > 0;

/** All that is playing is a filler: the caller is waiting for us, and may well add "yes" or "Swift". */
const onlyFillerAudible = (s) => s.unplayed.size > 0 && [...s.unplayed].every((id) => s.fillerClauses.has(id));

/**
 * Why a final is not the caller talking to us ('echo' | 'over_agent'), or null.
 * Echo can only begin while the agent is speaking, so speech that began after the agent
 * stopped always counts, even "yes, book it" (the agent's own words).
 */
function echoReason(g, s, text) {
  if (!g.opts.echoGuard || personHasFloor(s) || !s.startedOverAgent) return null;
  const words = wordsOf(text);
  if (!words.length) return null;
  const now = g.clock.now();
  const barged = s.bargedAt && now - s.bargedAt < 15_000;
  // Over the greeting: kept for when it ends, unless it is mostly the greeting's own words.
  if (!barged && s.startedOverGreeting) return agentWordsShare(g, s, words) >= 0.6 ? 'echo' : 'after_greeting';
  // Began over the agent and never interrupted it: its own voice, or someone else in the room.
  if (!barged && !s.startedOverFiller) return 'over_agent';
  if (!barged) {
    // Over a filler only: the caller's own answer ("yes", "Swift") counts unless it is the filler coming back.
    // One or two words always count ("சரி" over "சரி, ஒரு நிமிஷம்."): a real echo is most of the line.
    if (words.length <= 2) return null;
    const own = words.filter((w) => s.fillerWords.has(w)).length / words.length;
    return own >= 0.6 ? 'echo' : null;
  }
  // It did interrupt: still ignored when it is mostly the agent's own words (its echo set off the interruption).
  const recent = s.agentSaid.filter((x) => now - x.at < ECHO_MEMORY_MS);
  const overlap = words.filter((w) => recent.some((x) => x.words.has(w))).length / words.length;
  return overlap >= 0.6 ? 'echo' : null;
}

/** The share of these words the agent said lately. */
function agentWordsShare(g, s, words) {
  const now = g.clock.now();
  const recent = s.agentSaid.filter((x) => now - x.at < ECHO_MEMORY_MS);
  return words.filter((w) => recent.some((x) => x.words.has(w))).length / words.length;
}

/** The greeting ended: what the caller said over it becomes their turn now. */
function releaseHeldOverGreeting(g, s) {
  const held = s.heldOverGreeting.splice(0);
  for (const x of held) {
    s.startedOverAgent = false; // it is theirs now
    s.startedOverGreeting = false;
    onEarsFinal(g, s, x);
  }
}

const VOICED_RMS = 300; // about -40 dBFS: quieter frames are silence or a far-off sound
/** The loudness of a frame (RMS of PCM16), from every fourth sample. */
function frameRms(pcm) {
  if (!pcm || pcm.length < 2) return 0;
  let sum = 0;
  let n = 0;
  for (let i = 0; i + 1 < pcm.length; i += 8) {
    const v = pcm.readInt16LE(i);
    sum += v * v;
    n += 1;
  }
  return n ? Math.sqrt(sum / n) : 0;
}

/**
 * A voice much quieter than the caller's own (a TV or someone across the room) while the
 * agent was listening (gap 6): 'far_voice', or null. Learned from the caller's accepted
 * turns, so the first turns always count. Two in a row: maybe the caller is whispering,
 * so they are asked to speak up instead of being ignored again.
 */
function farVoice(g, s) {
  if (!g.opts.echoGuard || personHasFloor(s)) return null;
  // The loudest frame from a little before speech to text said it started, to now.
  const from = (s.speechStartedAt || g.clock.now()) - 800;
  for (const l of s.levels) if (l.at >= from && l.rms > s.speechPeak) s.speechPeak = l.rms;
  if (!s.speechPeak) return null;
  const peaks = s.voicePeaks;
  if (peaks.length >= 3) {
    const typical = [...peaks].sort((a, b) => a - b)[Math.floor(peaks.length / 2)];
    if (s.speechPeak < typical * g.opts.farVoiceRatio) {
      s.farCount += 1;
      if (s.farCount === 2) run(g, s, 'onFaint');
      return 'far_voice';
    }
  }
  s.farCount = 0;
  s.faintCount = 0;
  peaks.push(s.speechPeak);
  if (peaks.length > 6) peaks.shift();
  return null;
}

/** Speech that went on for a while with no words at all, twice: ask them to speak up (gap 9). */
function checkFaint(g, s) {
  const long = g.clock.now() - s.speechStartedAt >= 600;
  // Talk over the greeting is not the caller trying to answer: never "speak louder" for it.
  if (!long || personHasFloor(s) || s.phase !== 'agent' || s.startedOverGreeting) return;
  g.clock.setTimeout(() => {
    if (s.phase === 'ended' || s.heardWords || s.userSpeaking) return;
    s.faintCount += 1;
    if (s.faintCount === 2) run(g, s, 'onFaint');
  }, 1800);
}

/* ---------- silence ---------- */
// Levels 1, 2, 3 come at about 9, 20 and 35 s of nobody speaking after the agent
// finished. The agent's own "are you there?" pauses the count but does not reset it;
// only the caller does.

const silenceOpen = (s) =>
  s.phase === 'agent' && s.started && !s.closing && !s.muted && !s.userSpeaking && s.processing === 0 && s.unplayed.size === 0;

function updateSilence(g, s) {
  if (!silenceOpen(s)) return stopSilence(g, s);
  const levels = g.opts.silenceMs;
  if (s.silence || s.silenceLevel >= levels.length) return null;
  const next = s.silenceLevel;
  const wait = levels[next] - (next ? levels[next - 1] : 0);
  s.silence = g.clock.setTimeout(() => {
    s.silence = null;
    onSilence(g, s, next + 1);
  }, wait);
  return null;
}

/** The caller muted (to talk to someone in the room) or unmuted: no "are you there?" while muted. */
function onMute(g, s, msg) {
  s.muted = msg.on === true;
  callEvent(g, s, 'call.mute', { on: s.muted });
  if (s.muted) return stopSilence(g, s);
  return callerActive(g, s);
}

function stopSilence(g, s) {
  if (s.silence) g.clock.clearTimeout(s.silence);
  s.silence = null;
  return null;
}

function callerActive(g, s) {
  s.silenceLevel = 0;
  s.mediaWarned = false;
  stopSilence(g, s);
  updateSilence(g, s);
}

function onSilence(g, s, level) {
  if (!silenceOpen(s)) return;
  if (s.lane.listen === 'server' && g.clock.now() - s.lastAudioAt > g.opts.mediaGapMs) {
    // No microphone frames: the line is down or muted, which is not the caller staying quiet.
    if (!s.mediaWarned) s.conn.send({ type: 'error', code: 'no_audio', retry: true });
    s.mediaWarned = true;
    updateSilence(g, s); // look again later, at the same level
    return;
  }
  s.silenceLevel = level;
  run(g, s, 'onSilence', [level]);
  updateSilence(g, s); // if the conductor said nothing, keep counting
}

/* ---------- the conductor's actions ---------- */

function onAction(g, s, a) {
  if (!a || typeof a !== 'object') return;
  if (s.phase === 'ended' && a.type !== 'event') return;
  try {
    switch (a.type) {
      case 'say':
        return onSay(g, s, a);
      case 'clear':
        return onClear(g, s, a.genId);
      case 'state':
        return onConductorState(g, s, a.value);
      case 'lane':
        return onConductorLane(g, s, a);
      case 'handoff':
        return onHandoff(g, s, a.ticket || {});
      case 'handoff_cancel':
        return onHandoffCancel(g, s, a.reason);
      case 'event':
        return callEvent(g, s, a.name, a.data);
      case 'live':
        return onLive(g, s, a);
      case 'ended':
        return onConductorEnded(g, s, a);
      default:
        return g.log.warn(`[voice] ${tag(s)} unknown conductor action: ${String(a.type).slice(0, 40)}`);
    }
  } catch (err) {
    g.log.error(`[voice] ${tag(s)} conductor action ${a.type} failed: ${err.stack || err}`);
  }
}

/**
 * The conductor can turn the server's voice or ears off for the rest of the call
 * (for example the dialogue's daily limit says this call may not use the paid
 * voice), never on. The label sent is what is really in use, except native-audio.
 */
function onConductorLane(g, s, a) {
  if (!LANES.has(a.value)) return g.log.warn(`[voice] ${tag(s)} unknown lane from the conductor`);
  if (a.value === 'browser-voice' || a.speak === 'client') s.lane.speak = 'client';
  if (a.value === 'typing' || a.listen === 'client') {
    s.lane.listen = 'client';
    closeEars(g, s);
  }
  const reason = a.reason == null ? null : String(a.reason).slice(0, 64);
  return sendLane(s, reason, a.value === 'native-audio' ? a.value : laneValue(s.lane));
}

function setState(s, value) {
  if (s.state === value) return;
  s.state = value;
  s.conn.send({ type: 'state', value });
}

function onConductorState(g, s, value) {
  if (!STATES.has(value)) return g.log.warn(`[voice] ${tag(s)} unknown state from the conductor`);
  if (s.phase === 'holding') {
    // While the caller waits the session owns the state. "holding" from the conductor
    // means the caller chose to keep waiting after a callback offer: music again.
    if (value === 'holding' && s.ticket) sendHold(s, 'waiting');
    return null;
  }
  if (s.phase !== 'agent' || SESSION_STATES.has(value)) return null;
  return setState(s, value);
}

/* ---------- speaking ---------- */

function onSay(g, s, a) {
  if (!isU32(a.genId) || a.genId < 1 || !Array.isArray(a.clauses)) {
    return g.log.warn(`[voice] ${tag(s)} a say action needs a genId of 1 or more and clauses`);
  }
  if (s.phase === 'with_person') return null; // the person has the floor
  if (a.genId < s.gen || a.genId <= s.stoppedGen) return null; // superseded: never sent
  const clauses = a.clauses
    .filter((c) => c && isU16(c.clauseId) && typeof c.text === 'string' && c.text.trim())
    .map((c) => ({ clauseId: c.clauseId, text: c.text.trim().slice(0, g.opts.maxClauseChars) }));
  if (!clauses.length) return null;

  if (a.genId > s.gen) {
    // A newer generation replaces everything older.
    s.gen = a.genId;
    s.unplayed.clear();
    s.speech = { genId: a.genId, clauses: [], next: 0, busy: false, done: Promise.resolve() };
    s.fillerClauses.clear();
    s.fillerWords.clear();
  }
  const lang = LANGUAGE_IDS.includes(a.lang) ? a.lang : s.lang;
  const promptId = a.promptId == null ? null : String(a.promptId).slice(0, 64);
  if (a.lane === 'native-audio') return sayNative(g, s, a.genId, promptId, lang, clauses);
  s.conn.send({ type: 'say', genId: a.genId, promptId, lang, lane: SAY_LANES.has(a.lane) ? a.lane : 'template', clauses });
  rememberSaid(g, s, clauses.map((c) => c.text).join(' '));
  if (promptId === 'v1.greet' || promptId === 'v1.remind_greet') s.greetingGen = a.genId;
  for (const c of clauses) s.unplayed.add(c.clauseId);
  if (promptId === FILLER_PROMPT) {
    for (const c of clauses) s.fillerClauses.add(c.clauseId);
    for (const w of wordsOf(clauses.map((c) => c.text).join(' '))) s.fillerWords.add(w);
  }
  updateSilence(g, s);
  if (s.lane.speak !== 'server') return null; // the client speaks it with its own voice
  for (const c of clauses) s.speech.clauses.push({ ...c, lang, promptId, cache: Boolean(a.cache), job: null });
  return pump(g, s, s.speech);
}

const stale = (s, genId) =>
  s.phase === 'ended' || s.phase === 'with_person' || genId !== s.gen || genId <= s.stoppedGen || !s.conn.open;

/** Send a generation's clauses in order, making the next one while this one goes out. */
function pump(g, s, sp) {
  if (sp.busy) return;
  sp.busy = true;
  sp.done = speakClauses(g, s, sp)
    .catch((err) => g.log.error(`[voice] ${tag(s)} speaking failed: ${err.stack || err}`))
    .finally(() => {
      sp.busy = false;
      if (sp.next < sp.clauses.length && !stale(s, sp.genId)) pump(g, s, sp); // more arrived at the very end
    });
}

async function speakClauses(g, s, sp) {
  while (sp.next < sp.clauses.length && !stale(s, sp.genId)) {
    const c = sp.clauses[sp.next];
    if (s.lane.speak !== 'server') {
      // The lane changed to the client's voice: it speaks the rest itself.
      s.conn.send({ type: 'audio_end', genId: sp.genId, clauseId: c.clauseId, chunks: 0, bytes: 0, failed: true });
      sp.next += 1;
      continue;
    }
    const ahead = Math.min(sp.clauses.length, sp.next + g.opts.ttsLookahead);
    for (let i = sp.next; i < ahead; i++) if (!sp.clauses[i].job) sp.clauses[i].job = synthesize(g, s, sp.clauses[i]);
    const result = await c.job;
    if (stale(s, sp.genId)) return;
    sendClause(g, s, sp.genId, c, result);
    sp.next += 1;
  }
}

/** Text to speech for one clause. Always resolves: { audio, mime } | { failed } | { unavailable }. */
async function synthesize(g, s, c) {
  const ttsStart = g.clock.now();
  try {
    const out = await withTimeout(
      g.clock,
      (async () => g.mouth.speak({ text: c.text, lang: c.lang, promptId: c.promptId, cache: c.cache }))(),
      g.opts.ttsTimeoutMs,
    );
    if (s.dev) dev(g, s, 'tts.done', { provider: out && out.provider ? out.provider : 'sarvam bulbul', ms: g.clock.now() - ttsStart, chars: c.text.length, lang: c.lang, cached: Boolean(out && out.cached) });
    if (!out) return { unavailable: true };
    const audio = Buffer.isBuffer(out.audio) ? out.audio : out.audio ? Buffer.from(out.audio) : null;
    if (!audio || !audio.length) return { failed: true };
    if (!out.cached) {
      const model = typeof out.model === 'string' && out.model ? out.model : 'unknown';
      s.usage.spoken[model] = (s.usage.spoken[model] || 0) + String(c.text || '').length;
    }
    return { audio, mime: String(out.mime || 'audio/mpeg') };
  } catch (err) {
    g.log.warn(`[voice] ${tag(s)} text to speech failed: ${err.message}`);
    return { failed: true };
  }
}

function audioHeader(genId, clauseId, chunk) {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(genId, 0);
  header.writeUInt16LE(clauseId, 4);
  header.writeUInt16LE(chunk, 6);
  return header;
}

function sendClause(g, s, genId, c, result) {
  const size = g.opts.audioChunkBytes;
  const chunks = result.audio ? Math.ceil(result.audio.length / size) : 0;
  if (!result.audio || chunks > 0xffff) {
    s.conn.send({ type: 'audio_end', genId, clauseId: c.clauseId, chunks: 0, bytes: 0, failed: true });
    s.ttsFailures += 1;
    if (result.unavailable || s.ttsFailures >= g.opts.ttsFailuresBeforeSwitch) {
      switchToClientVoice(s, result.unavailable ? 'tts_unavailable' : 'tts_failed');
    }
    return;
  }
  s.ttsFailures = 0;
  const bytes = result.audio.length;
  s.conn.send({ type: 'audio_start', genId, clauseId: c.clauseId, mime: result.mime, chunks, bytes });
  if (genId > s.turnGenFloor) s.timing.mark('firstAudio');
  for (let i = 0; i < chunks; i++) {
    s.conn.sendBinary(Buffer.concat([audioHeader(genId, c.clauseId, i), result.audio.subarray(i * size, (i + 1) * size)]));
  }
  s.conn.send({ type: 'audio_end', genId, clauseId: c.clauseId, chunks, bytes });
}

function switchToClientVoice(s, reason) {
  if (s.lane.speak === 'client') return;
  s.lane.speak = 'client';
  s.conn.send({ type: 'error', code: reason, retry: false });
  sendLane(s, reason);
}

function onClear(g, s, genId) {
  if (!isU32(genId) || genId < 1) return;
  stopSpeech(s, genId);
  s.conn.send({ type: 'clear', genId });
  updateSilence(g, s);
}

/* ---------- the native-audio lane (hybrid-conductor.js: Gemini Live talks, our tools decide) ---------- */
// While s.native: microphone frames go to the conductor, not to speech to text, and the
// agent's voice comes back as a stream. `live` actions from the conductor:
//   audio {genId, pcm}   PCM16 16 kHz, sent DOWN as [seq u32][genId u32][PCM16] (lane native-audio)
//   clear {genId}        the caller talked over it: the client drops what it has queued
//   heard {text, final}  the caller's words, as partial and final
//   cascade {reason}     the cascade has the call from now on: ears open, lane cascade

function liveAudioIn(g, s, pcm) {
  if (s.phase !== 'agent' || !s.conductor || typeof s.conductor.onAudio !== 'function') return null;
  try {
    s.conductor.onAudio(pcm);
  } catch (err) {
    g.log.error(`[voice] ${tag(s)} conductor.onAudio failed: ${err.message}`);
  }
  return null;
}

function onLive(g, s, a) {
  if (a.kind === 'cascade') {
    s.native = false;
    if (s.hello.in === INPUT_FORMAT && !s.ears && s.lane.listen === 'server') s.ears = openEars(g, s);
    s.lane.listen = s.ears ? 'server' : 'client';
    return sendLane(s, a.reason ? String(a.reason).slice(0, 64) : 'fallback');
  }
  if (!s.native || s.phase !== 'agent') return null; // on hold or with a person, the cascade has the call
  if (a.kind === 'audio' && Buffer.isBuffer(a.pcm) && isU32(a.genId)) {
    for (let off = 0; off < a.pcm.length; off += g.opts.audioChunkBytes) {
      const head = Buffer.alloc(8);
      head.writeUInt32LE((s.liveSeq = ((s.liveSeq || 0) + 1) >>> 0), 0);
      head.writeUInt32LE(a.genId, 4);
      s.conn.sendBinary(Buffer.concat([head, a.pcm.subarray(off, off + g.opts.audioChunkBytes)]));
    }
    return null;
  }
  if (a.kind === 'clear' && isU32(a.genId)) return s.conn.send({ type: 'clear', genId: a.genId });
  if (a.kind === 'heard' && typeof a.text === 'string' && a.text.trim()) {
    const msg = { type: a.final ? 'final' : 'partial', text: a.text.trim().slice(0, g.opts.maxTurnChars), lang: LANGUAGE_IDS.includes(a.lang) ? a.lang : s.lang, turnSeq: s.turnSeq };
    if (a.final) {
      msg.source = 'stt';
      s.turnSeq += 1;
    }
    s.conn.send(msg);
    toDesk(s, msg);
    return callerActive(g, s);
  }
  return null;
}

/** The agent's words on the native-audio lane: captions only (the voice is the stream). */
function sayNative(g, s, genId, promptId, lang, clauses) {
  s.conn.send({ type: 'say', genId, promptId, lang, lane: 'native-audio', clauses });
  rememberSaid(g, s, clauses.map((c) => c.text).join(' '));
  return null;
}

/* ---------- the desk queue, as the caller sees it ---------- */

function sendHold(s, state) {
  s.holdState = state;
  const position = state === 'connected' || !s.ticket ? null : s.ticket.position;
  s.conn.send({ type: 'hold', state, position });
}

function onHandoff(g, s, t) {
  const fields = {
    kind: typeof t.kind === 'string' && t.kind ? t.kind : 'unsure',
    urgent: Boolean(t.urgent),
    packet: t.packet && typeof t.packet === 'object' ? t.packet : null,
  };
  if (s.ticket) {
    // The same call handed over again (an emergency heard while waiting): one ticket, updated.
    const r = g.queue.update(s.ticket.ticketId, fields);
    if (!r.ok) g.log.warn(`[voice] ${tag(s)} handoff update refused: ${r.error}`);
    return null;
  }
  if (s.phase !== 'agent' || s.closing) return g.log.warn(`[voice] ${tag(s)} handoff ignored: the call is ending`);
  // The caller is told about the hold a moment later, so a ticket the dialogue turns
  // into a callback in the same step (nobody at the desk) never shows "holding" or the
  // music at all. Queued before enqueue, so it comes before the queue's own no-desk event.
  let announce = null;
  queueMicrotask(() => announce && announce());
  const r = g.queue.enqueue(
    { ...fields, packet: fields.packet || {}, lang: LANGUAGE_IDS.includes(t.lang) ? t.lang : s.lang, callId: s.callId },
    (evt) => onQueueEvent(g, s, evt),
  );
  const ticket = { ticketId: r.ticketId, position: r.position };
  s.ticket = ticket;
  s.phase = 'holding';
  stopSilence(g, s);
  announce = () => announceHold(s, ticket, r.desksOnline);
  return null;
}

function announceHold(s, ticket, desksOnline) {
  if (s.phase !== 'holding' || s.ticket !== ticket) return;
  setState(s, 'holding');
  // With no desk online, the queue's no-desk event follows at once: no music.
  if (desksOnline > 0) sendHold(s, 'waiting');
}

/**
 * The dialogue takes the call out of the queue. reason 'callback': the desk keeps
 * the ticket as a callback (we told the caller we would ring back); 'no_desk': we
 * could not promise that (no number), so the desk sees it as missed; anything else:
 * cancelled.
 */
function onHandoffCancel(g, s, reason) {
  if (!s.ticket || s.phase !== 'holding') return;
  const { ticketId } = s.ticket;
  if (reason === 'no_desk') g.queue.abandon(ticketId);
  else g.queue.cancel(ticketId, reason === 'callback' ? 'callback' : String(reason || 'cancelled').slice(0, 32));
  s.ticket = null;
  s.holdState = null;
  s.phase = 'agent';
  updateSilence(g, s);
  // Leave "holding" only if the dialogue does not say something at once (it usually does).
  queueMicrotask(() => {
    if (s.phase === 'agent' && s.state === 'holding') setState(s, 'listening');
  });
}

function onQueueEvent(g, s, evt) {
  if (s.phase === 'ended' || !s.ticket) return;
  if (evt.type === 'position') {
    s.ticket.position = evt.position;
    sendHold(s, s.holdState === 'callback_offered' ? 'callback_offered' : 'waiting');
  } else if (evt.type === 'waiting') {
    s.ticket.position = evt.position;
    if (evt.reason === 'desk_lost') leavePerson(g, s, 'holding');
    sendHold(s, 'waiting');
  } else if (evt.type === 'callback_offer') {
    sendHold(s, 'callback_offered');
  } else if (evt.type === 'connected') {
    return joinPerson(g, s, evt); // it tells the conductor itself, before the line opens
  } else if (evt.type === 'desk_ended') {
    s.ticket = null;
    s.holdState = null;
    leavePerson(g, s, 'agent');
  }
  return run(g, s, 'onQueue', [evt]);
}

/**
 * A person accepted. The agent's own speech stops and the music stops; the
 * conductor says its line ("You're connected"), and once that has gone out
 * (or after connectLineMs) the live line opens.
 */
function joinPerson(g, s, evt) {
  const desk = g.desks.get(evt.deskUser);
  if (s.gen > s.stoppedGen) s.conn.send({ type: 'clear', genId: s.gen });
  stopSpeech(s, s.gen);
  s.phase = 'connecting';
  stopSilence(g, s);
  sendHold(s, 'connected');
  if (desk) {
    s.desk = desk;
    desk.call = s;
  } else {
    g.log.error(`[voice] ${tag(s)} accepted by a desk that is not connected`);
  }
  return connectLine(g, s, evt).catch((err) => g.log.error(`[voice] ${tag(s)} opening the line failed: ${err.stack || err}`));
}

async function connectLine(g, s, evt) {
  const until = g.clock.now() + g.opts.connectLineMs;
  await run(g, s, 'onQueue', [evt], g.opts.connectLineMs);
  await finishSpeaking(g, s, Math.max(1, until - g.clock.now()));
  if (s.phase !== 'connecting') return; // the caller left, or the desk dropped or ended, meanwhile
  s.phase = 'with_person';
  setState(s, 'with_person');
  const desk = s.desk;
  if (!desk) return;
  s.bridge = createBridge({ customer: s.conn.ws, desk: desk.conn.ws, maxBufferedBytes: g.opts.bridgeMaxBufferedBytes });
  desk.bridge = s.bridge;
  const ticket = g.queue.get(s.ticket.ticketId) || {};
  desk.conn.send({
    type: 'connected',
    ticketId: s.ticket.ticketId,
    callId: s.callId,
    kind: ticket.kind,
    urgent: ticket.urgent,
    lang: ticket.lang,
    packet: ticket.packet,
  });
}

function unlinkDesk(s) {
  if (s.bridge) s.bridge.stop();
  if (s.desk) {
    s.desk.call = null;
    s.desk.bridge = null;
  }
  s.bridge = null;
  s.desk = null;
}

function leavePerson(g, s, phase) {
  unlinkDesk(s);
  s.phase = phase;
  setState(s, phase === 'holding' ? 'holding' : 'listening');
  updateSilence(g, s);
}

/** Live transcript and call events go to the desk on this call, once its line is open. */
function toDesk(s, msg) {
  if (s.desk && s.phase === 'with_person') s.desk.conn.send({ ...msg, ticketId: s.ticket ? s.ticket.ticketId : null });
}

function callEvent(g, s, name, data) {
  if (typeof name !== 'string' || !name) return;
  // Turn timings for the on-demand agent's call summary (the first-word delay).
  if (name === 'call.timing' && s.conductor && typeof s.conductor.onTiming === 'function') {
    try {
      s.conductor.onTiming(data);
    } catch (err) {
      g.log.warn(`[voice] ${tag(s)} conductor.onTiming failed: ${err.message}`);
    }
  }
  if (s.dev && name !== 'call.view') dev(g, s, name, data);
  if (name === 'call.view') {
    // The caller's own screen: the step, the "Book this visit?" offer, the booking (call-conductor's customerView).
    if (s.phase !== 'ended' && data && typeof data === 'object') s.conn.send({ type: 'call', view: data });
    return; // not for the desk: it has the full call on /api/desk
  }
  if (name === 'call.resumed' && s.phase !== 'ended') {
    // The call picked up where it dropped (edge case 22): the page can say so.
    const from = data && typeof data.from === 'string' ? data.from.slice(0, 32) : 'connection_lost';
    s.conn.send({ type: 'resumed', from });
  }
  toDesk(s, { type: 'event', name: name.slice(0, 64), data: data === undefined ? null : data });
  if (!g.onCallEvent) return;
  try {
    g.onCallEvent(s.callId, { name, data });
  } catch (err) {
    g.log.error(`[voice] onCallEvent failed: ${err.message}`);
  }
}

/* ---------- the developer panel ---------- */

/** One line on the caller's developer panel: ms since the call began, what happened, and its data. */
function dev(g, s, name, data) {
  if (!s.dev || !s.conn || !s.conn.open) return;
  s.conn.send({ type: 'dev', t: g.clock.now() - (s.devStart || g.clock.now()), name, data: data === undefined ? null : data });
}

/** What this call runs on: shown once at the top of the panel. */
function devSetup(g, s) {
  return {
    engine: process.env.CARFIX_VOICE_ENGINE || 'call',
    ears: s.native ? 'the dialogue model hears the caller itself' : g.createEars ? config.stt || process.env.CARFIX_STT || 'sarvam' : 'none (the browser listens)',
    brain: config.claudeEnabled ? `${config.claudeModel}${config.claudeCompact ? ', compact' : ''}, effort ${config.claudeEffort}, rules first` : 'rules only',
    voice: g.mouth ? 'sarvam bulbul' : 'the browser',
    languages: config.languages,
    echoGuard: g.opts.echoGuard,
    silenceMs: g.opts.silenceMs,
  };
}

/* ---------- ending ---------- */

function onConductorEnded(g, s, a) {
  if (s.endInfo) return;
  s.endInfo = {
    reason: String(a.reason || 'ended').slice(0, 64),
    caseRef: a.caseRef == null ? null : String(a.caseRef).slice(0, 64),
  };
  s.conductorEnded = true;
  s.closing = true;
  stopSilence(g, s);
  finishSpeaking(g, s)
    .then(() => endCall(g, s, s.endInfo.reason))
    .catch((err) => g.log.error(`[voice] ${tag(s)} ending the call failed: ${err.stack || err}`));
}

/** Let the last words (a goodbye, "You're connected") finish going out, for a while at most. */
async function finishSpeaking(g, s, ms = g.opts.endDrainMs) {
  const until = g.clock.now() + ms;
  while (s.speech && s.speech.busy && g.clock.now() < until && s.phase !== 'ended') {
    await withTimeout(g.clock, s.speech.done, Math.max(1, until - g.clock.now())).catch(() => {});
  }
}

async function hangUp(g, s) {
  if (s.phase === 'ended' || s.hangingUp) return;
  s.hangingUp = true;
  s.closing = true;
  s.merger.cancel();
  stopSpeech(s, s.gen);
  stopSilence(g, s);
  if (!s.conductorEnded) {
    s.conductorEnded = true;
    await run(g, s, 'end', ['hangup'], g.opts.conductorTimeoutMs);
  }
  endCall(g, s, 'hangup');
}

function endCall(g, s, reason, { code = CLOSE.normal, closeReason, closed = false } = {}) {
  if (s.phase === 'ended') return;
  const info = s.endInfo || { reason, caseRef: null };
  s.phase = 'ended';
  s.closing = true;
  g.clock.clearTimeout(s.helloTimer);
  stopSilence(g, s);
  closeTurn(g, s);
  g.live.delete(s.callId);
  rememberEnded(g, s.claims);
  if (s.desk) {
    s.desk.conn.send({ type: 'call_ended', ticketId: s.ticket ? s.ticket.ticketId : null, reason: 'caller_left' });
    unlinkDesk(s);
  }
  if (s.ticket) {
    g.queue.abandon(s.ticket.ticketId); // a waiting ticket stays on the desk's list as missed
    s.ticket = null;
  }
  if (s.merger) s.merger.cancel();
  closeEars(g, s);
  if (s.timing) s.timing.finish();
  if (!closed && s.conn.open) {
    s.conn.send({ type: 'state', value: 'ended' });
    s.conn.send({ type: 'ended', reason: info.reason, caseRef: info.caseRef });
    s.conn.close(code, String(closeReason || info.reason).slice(0, 100));
  }
  if (s.conductor && !s.conductorEnded) {
    s.conductorEnded = true;
    run(g, s, 'end', [reason], g.opts.conductorTimeoutMs);
  }
}

function rememberEnded(g, claims) {
  const now = g.clock.now();
  if (g.ended.size > 2000) for (const [sid, exp] of g.ended) if (exp <= now) g.ended.delete(sid);
  g.ended.set(claims.sid, claims.exp * 1000);
}

/* ---------- a desk page ---------- */

const DESK_HANDLERS = { json: onDeskMessage, binary: onDeskAudio };

function startDesk(g, conn, claims) {
  const d = { conn, claims, deskId: claims.sub, phase: 'hello', call: null, bridge: null, offered: null, replaced: false };
  d.helloTimer = g.clock.setTimeout(() => {
    if (d.phase === 'hello') conn.close(CLOSE.timeout, 'hello_timeout');
  }, g.opts.helloTimeoutMs);
  conn.ws.on('message', (data, isBinary) => receive(g, d, data, isBinary, DESK_HANDLERS));
  conn.ws.on('close', () => onDeskClosed(g, d));
}

function onDeskMessage(g, d, msg) {
  if (msg.type === 'ping') return d.conn.send({ type: 'pong' });
  if (msg.type === 'hello') return onDeskHello(g, d, msg);
  if (d.phase !== 'ready') return protocolError(g, d.conn, 'hello_required');
  if (msg.type === 'accept') return onAccept(g, d, msg);
  if (msg.type === 'end') return onDeskEnd(g, d, msg);
  return protocolError(g, d.conn, CUSTOMER_ONLY.has(msg.type) ? 'wrong_role' : 'unknown_type');
}

function onDeskHello(g, d, msg) {
  if (d.phase !== 'hello') return protocolError(g, d.conn, 'already_started');
  g.clock.clearTimeout(d.helloTimer);
  if (msg.v !== PROTOCOL_VERSION) {
    d.conn.send({ type: 'error', code: 'unsupported_version', retry: false });
    return d.conn.close(CLOSE.version, 'unsupported_version');
  }
  // One socket per desk user: a newer one (a reload, a second tab) replaces the older.
  const old = g.desks.get(d.deskId);
  if (old) {
    old.replaced = true;
    old.phase = 'closed';
    dropDesk(g, old, true);
    old.conn.close(CLOSE.inUse, 'replaced');
  }
  g.desks.set(d.deskId, d);
  g.queue.deskOnline(d.deskId);
  d.phase = 'ready';
  d.conn.send({ type: 'ready', v: PROTOCOL_VERSION, sessionId: d.claims.sid, role: 'desk', deskUser: d.deskId, limits: limitsFor(g) });
  return refreshDesk(g, d);
}

function refreshDesk(g, d) {
  if (d.phase !== 'ready') return;
  d.conn.send({ type: 'queue', tickets: g.queue.list() });
  const offer = g.queue.offerFor(d.deskId);
  if (!offer) {
    d.offered = null;
    return;
  }
  // Offered again when the head of the queue changes, or when the same ticket changed
  // (an emergency heard while waiting: urgent, a new kind and packet).
  const offered = `${offer.ticketId}#${offer.version}`;
  if (offered === d.offered) return;
  d.offered = offered;
  d.conn.send({
    type: 'offer',
    ticketId: offer.ticketId,
    kind: offer.kind,
    urgent: offer.urgent,
    lang: offer.lang,
    waitedMs: offer.waitedMs,
    packet: offer.packet,
  });
}

function refreshDesks(g) {
  for (const d of g.desks.values()) refreshDesk(g, d);
}

function onAccept(g, d, msg) {
  const ticket = typeof msg.ticketId === 'string' ? g.queue.get(msg.ticketId) : null;
  if (!ticket) return d.conn.send({ type: 'error', code: 'no_such_ticket', retry: false });
  if (!g.live.has(ticket.callId)) return d.conn.send({ type: 'error', code: 'caller_gone', retry: false });
  // The caller starts joining inside this, on the 'connected' event; the desk gets
  // `connected` when the live line opens, after the caller heard "You're connected".
  const r = g.queue.accept(ticket.ticketId, d.deskId);
  if (!r.ok) return d.conn.send({ type: 'error', code: r.error, retry: false });
  d.offered = null;
  return null;
}

function onDeskEnd(g, d, msg) {
  const caller = d.call;
  if (!caller || !caller.ticket || caller.ticket.ticketId !== msg.ticketId) {
    return d.conn.send({ type: 'error', code: 'not_on_call', retry: false });
  }
  const { ticketId } = caller.ticket;
  g.queue.end(ticketId); // the caller hears the agent again, on the 'desk_ended' event
  return d.conn.send({ type: 'call_ended', ticketId, reason: 'desk_ended' });
}

function onDeskAudio(g, d, data) {
  if (d.phase !== 'ready') return null;
  if (!readUpFrame(data, g.opts.maxUpAudioBytes)) return protocolError(g, d.conn, 'bad_frame');
  if (d.bridge) d.bridge.fromDesk(data);
  return null;
}

/** The desk's socket is gone (or replaced): a call it was on goes back to the queue. */
function dropDesk(g, d, replaced = false) {
  const caller = d.call;
  if (caller && caller.ticket) g.queue.requeue(caller.ticket.ticketId);
  if (!replaced && g.desks.get(d.deskId) === d) {
    g.desks.delete(d.deskId);
    g.queue.deskOffline(d.deskId);
  }
}

function onDeskClosed(g, d) {
  g.clock.clearTimeout(d.helloTimer);
  if (d.replaced) return;
  d.phase = 'closed';
  dropDesk(g, d);
}

/* ---------- the default mouth: V1's Sarvam text to speech ---------- */

/**
 * Wraps speech.synthesize as a mouth. Template lines marked cacheable are kept
 * in memory (up to maxCacheBytes, least recently used first out), so the
 * greeting and waiting lines cost nothing after the first call.
 */
function createSarvamMouth({ synthesize, available, onUsedUp, maxCacheBytes = 8 * 1024 * 1024 } = {}) {
  const speech = synthesize ? null : require('../speech');
  const budget = available && onUsedUp ? null : require('../budget');
  const make = synthesize || speech.synthesize;
  const isAvailable = available || budget.sarvamAvailable;
  const usedUp = onUsedUp || budget.markSarvamUsedUp;
  const cache = new Map();
  let cachedBytes = 0;

  function remember(key, value) {
    if (value.audio.length > maxCacheBytes / 8) return; // one clip never fills the cache
    cache.set(key, value);
    cachedBytes += value.audio.length;
    for (const [k, v] of cache) {
      if (cachedBytes <= maxCacheBytes) break;
      cache.delete(k);
      cachedBytes -= v.audio.length;
    }
  }

  return {
    mimes: ['audio/mpeg'],
    available: () => Boolean(isAvailable()),
    async speak({ text, lang, cache: cacheable }) {
      const key = `${lang}|${text}`;
      // Always looked up (a warmed sentence helps any line); only cacheable lines are stored.
      const hit = cache.get(key);
      if (hit) {
        cache.delete(key); // most recently used goes last
        cache.set(key, hit);
        return { ...hit, cached: true };
      }
      if (!isAvailable()) return null;
      let out;
      try {
        out = await make(text, lang);
      } catch (err) {
        if (err.creditUsedUp) {
          usedUp();
          return null;
        }
        throw err;
      }
      const result = { audio: out.data, mime: out.mime };
      if (cacheable) remember(key, result);
      // cached: speech.js had it already (no charge); model: the voice model billed for it.
      return { ...result, cached: Boolean(out.cached), model: out.model || (speech ? speech.voiceFor(lang).model : null) };
    },
    get cachedBytes() {
      return cachedBytes;
    },
  };
}

const defaultMouth = () => (config.sarvamEnabled ? createSarvamMouth() : null);

/* ---------- speed settings and the voice warm-up ---------- */

const SPEED_DEFAULTS = {
  sttSilenceMs: 500, // ears-sarvam.js's own default
  holdShortMs: 350, // turn.js's own defaults
  holdLongMs: 1400,
  fastAnswers: false,
  ttsWarmup: false,
  warmupLangs: ['en'],
  warmupMaxChars: 1500, // per language, so a start spends a bounded amount of credit
  longTurnMs: 40_000, // one turn this long gets "Okay, I'm listening." once (edge case 21)
};

/**
 * The speed settings, from the environment, each with today's value as default.
 * A value that is not a whole number in range keeps the default, with a warning.
 *   CARFIX_STT_SILENCE_MS      end-of-speech silence asked of speech to text   100..5000   (500)
 *   CARFIX_TURN_HOLD_SHORT_MS  turn.js's hold after a finished-sounding piece   0..5000     (350)
 *   CARFIX_TURN_HOLD_LONG_MS   after "and", "um" or a one-word fragment         0..10000    (1400, never below the short hold)
 *   CARFIX_TURN_FAST_ANSWERS   a lone yes/no or number is handed on at once      true|false  (false)
 *   CARFIX_TTS_WARMUP          make the most-said fixed sentences once at start  true|false  (false)
 *   CARFIX_TTS_WARMUP_LANGS    for these languages                               en,hi,kn,ta,te (en)
 *   CARFIX_LONG_TURN_MS        a turn this long gets one "Okay, I'm listening."  5000..600000 (40000)
 */
function speedSettings(env = process.env, log = console) {
  const out = { ...SPEED_DEFAULTS };
  const whole = (name, key, min, max) => {
    const raw = String(env[name] ?? '').trim();
    if (!raw) return;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= min && n <= max) out[key] = n;
    else log.warn(`[voice] ${name}="${raw.slice(0, 20)}" is not a whole number from ${min} to ${max}; using ${out[key]}.`);
  };
  const flag = (name, key) => {
    const raw = String(env[name] ?? '').trim();
    if (!raw) return;
    if (/^(1|true|yes|on)$/i.test(raw)) out[key] = true;
    else if (/^(0|false|no|off)$/i.test(raw)) out[key] = false;
    else log.warn(`[voice] ${name}="${raw.slice(0, 20)}" is not true or false; using ${out[key]}.`);
  };
  whole('CARFIX_STT_SILENCE_MS', 'sttSilenceMs', 100, 5000);
  whole('CARFIX_TURN_HOLD_SHORT_MS', 'holdShortMs', 0, 5000);
  whole('CARFIX_TURN_HOLD_LONG_MS', 'holdLongMs', 0, 10000);
  whole('CARFIX_LONG_TURN_MS', 'longTurnMs', 5000, 600000);
  if (out.holdLongMs < out.holdShortMs) {
    log.warn(`[voice] CARFIX_TURN_HOLD_LONG_MS is below the short hold; using ${out.holdShortMs}.`);
    out.holdLongMs = out.holdShortMs;
  }
  flag('CARFIX_TURN_FAST_ANSWERS', 'fastAnswers');
  flag('CARFIX_TTS_WARMUP', 'ttsWarmup');
  const langs = String(env.CARFIX_TTS_WARMUP_LANGS ?? '')
    .split(',')
    .map((l) => l.trim().toLowerCase())
    .filter((l) => LANGUAGE_IDS.includes(l));
  if (langs.length) out.warmupLangs = [...new Set(langs)];
  return out;
}

// The fixed sentences a call says most, in the order they are warmed (most used first):
// call.js's lines (server/phrases.js) and the hold lines (server/voice/prompts.js).
// Only sentences with no placeholder (other than the brand) are fixed.
const WARM_PHRASES = ['greetAny', 'greet', 'askCar', 'askArea', 'askAreaBoth', 'offer', 'costFixed', 'visitNeeded', 'booked', 'noInput', 'handoffHuman'];
const WARM_PROMPTS = ['still_waiting_next', 'hold_reassure', 'connected', 'callback_later', 'callback_later_busy', 'no_desk_sorry', 'goodbye'];

/** The fixed sentences to warm for one language, split as the session speaks them (one clause each). */
function warmUpSentences(lang) {
  const { PHRASES } = require('../phrases');
  const { splitSentences } = require('../speech');
  const P = require('./prompts');
  const out = [];
  const add = (sentence) => {
    const t = sentence.trim();
    if (t && !/\{\w+\}/.test(t) && !out.includes(t)) out.push(t);
  };
  const table = PHRASES[lang] || PHRASES.en;
  for (const key of WARM_PHRASES) {
    const template = table[key] || PHRASES.en[key];
    if (!template) continue;
    for (const sentence of splitSentences(template)) {
      const filled = sentence.replace(/\{brand\}/g, config.brand);
      add(filled.charAt(0).toUpperCase() + filled.slice(1));
    }
  }
  for (const id of WARM_PROMPTS) {
    if (!P.PROMPTS[id] || P.placeholdersOf(P.PROMPTS[id].en).length) continue;
    for (const clause of P.splitClauses(P.text(id, lang))) add(clause);
  }
  return out;
}

/**
 * Make the most-said fixed sentences once, so their first use in a call costs no
 * synthesis time (they land in the mouth's cache and speech.js's). One at a time,
 * at most maxChars per language; failures are counted, never thrown.
 * Returns { sentences, chars, failed }.
 */
async function warmUp({ mouth, langs = ['en'], maxChars = SPEED_DEFAULTS.warmupMaxChars, log = console, sentencesFor = warmUpSentences } = {}) {
  const plan = [];
  for (const lang of langs) {
    let chars = 0;
    for (const text of sentencesFor(lang)) {
      if (chars + text.length > maxChars) break;
      chars += text.length;
      plan.push({ lang, text });
    }
  }
  const chars = plan.reduce((n, p) => n + p.text.length, 0);
  let failed = 0;
  for (const { lang, text } of plan) {
    try {
      const out = await mouth.speak({ text, lang, promptId: 'warmup', cache: true });
      if (!out) failed += 1;
    } catch {
      failed += 1;
    }
  }
  log.info(`[voice] voice warm-up (${langs.join(', ')}): sent ${plan.length} sentences, ${chars} characters${failed ? `, ${failed} failed` : ''}.`);
  return { sentences: plan.length, chars, failed };
}

/**
 * The default ears: ./ears-sarvam.js (Sarvam realtime speech to text) when that
 * file exists and SARVAM_API_KEY is set; otherwise none, and callers type or use
 * their device's own recognition. A file that fails to load is reported, not fatal.
 */
function defaultEars(log = console, { enabled = config.sarvamEnabled, load = () => require('./ears-sarvam') } = {}) {
  const none = () => null;
  if (!enabled) return none;
  let mod;
  try {
    mod = load();
  } catch (err) {
    const missing = err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes('ears-sarvam');
    if (!missing) log.warn(`[voice] ears-sarvam.js did not load, so the server will not listen: ${err.message}`);
    return none;
  }
  const make = mod && typeof mod.createEars === 'function' ? mod.createEars : typeof mod === 'function' ? mod : null;
  if (!make) {
    log.warn('[voice] ears-sarvam.js has no createEars(opts), so the server will not listen.');
    return none;
  }
  return make;
}

/* ---------- making sessions ---------- */

/**
 * A new session and its token. The app's sign-in calls this with what it knows:
 *   { role: 'customer', sub: customerId, phone, lang, direction, visitId? }
 *   { role: 'desk', sub: deskUser, lang }
 * Returns { sessionId, token, expiresAt, wsPath }. Throws a TokenError (code
 * bad_claims) when the claims are not valid.
 */
function createSession(claims, { ttlSeconds = SESSION_TTL_SECONDS } = {}) {
  const sessionId = `vs_${crypto.randomBytes(9).toString('base64url')}`;
  const signed = token.mint({ ...claims, sid: sessionId }, ttlSeconds);
  const { exp } = token.verify(signed);
  return { sessionId, token: signed, expiresAt: new Date(exp * 1000).toISOString(), wsPath: `${DEFAULTS.path}?token=${signed}` };
}

/**
 * Extra inputs on POST /api/voice/sessions that only make sense while building
 * (a phone number for an anonymous caller, an outbound call to any visit id):
 * allowed unless NODE_ENV=production, or when VOICE_DEV_TOKENS=1.
 */
const devTokensEnabled = () =>
  process.env.NODE_ENV !== 'production' || /^(1|true|yes)$/i.test(String(process.env.VOICE_DEV_TOKENS || '').trim());

/** ws:// or wss:// on the host the request came to. */
function wsUrlFor(req, wsPath) {
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const secure = Boolean(req.socket && req.socket.encrypted) || (config.trustProxy && forwarded === 'https');
  const host = String(req.headers.host || 'localhost').replace(/[^\w.:[\]-]/g, '');
  return `${secure ? 'wss' : 'ws'}://${host}${wsPath}`;
}

module.exports = {
  attach,
  createSession,
  devTokensEnabled,
  wsUrlFor,
  createSarvamMouth,
  defaultEars,
  speedSettings,
  warmUp,
  warmUpSentences,
  SPEED_DEFAULTS,
  readUpFrame,
  PROTOCOL_VERSION,
  CLOSE,
  DEFAULTS,
};
