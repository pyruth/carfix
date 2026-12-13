'use strict';

/**
 * The hybrid lane behind the conductor interface (CARFIX_VOICE_ENGINE=gemini):
 * Gemini Live does the talking (gemini-lane.js), our code does the deciding
 * (lane-tools.js), and today's cascade (call-conductor.js over call.js) is the
 * backup, with the same call record all the way through.
 *
 *   const createConductor = createHybridConductorFactory();  // createConductor.nativeAudio === true
 *   const c = createConductor({ callId, session, clock, emit, desksOnline });
 *
 * session.nativeAudio is true when the session can pass the caller's audio to us and
 * stream ours back (the client said it plays audio/pcm;rate=16000). Then:
 *   c.onAudio(pcm)   every microphone frame (the session opens no speech to text)
 * and besides the usual actions this emits `live` actions (session.js, "the native-audio lane"):
 *   { type: 'live', kind: 'audio', genId, pcm }       reply audio, PCM16 16 kHz
 *   { type: 'live', kind: 'clear', genId }            the caller talked over it: drop it now
 *   { type: 'live', kind: 'heard', text, final, lang } the caller's words (partial, then final)
 *   { type: 'live', kind: 'cascade', reason }         from now on the cascade: open the ears
 * and `say` with lane 'native-audio' for the agent's words (captions only, never voiced).
 *
 * The call is call.js's own (call.startCall), so the desk, the customer app, the saved
 * history and Supabase sync see it exactly as a cascade call: after every turn and
 * tool the desk view is saved (bookings.saveCall) and the caller's screen gets
 * 'call.view'. The tools write call.js's fields; the transcript gets both sides.
 *
 * Into the cascade (toCascade), the call goes on with nothing asked twice:
 *   - at the start, when the lane cannot be used: a language other than en/hi/ta, no
 *     GEMINI_API_KEY, a reminder call, a client that cannot play the stream, or the
 *     day's paid-voice limit (then the browser's own voice, as call.js says);
 *   - Gemini fails to connect (the cascade says the greeting), errors, or closes for
 *     good mid-call: call-conductor adopts the same call.js call; its first line is
 *     the question for the first thing still missing (problem, car, area), or the
 *     price and time again when they were found, or "anything else?" after a booking;
 *   - transfer_to_desk: the call is marked handed over (as call.js does) and adopted,
 *     so the desk ticket, hold music, waiting lines, the 20-minute callback rule,
 *     "You're connected" and the live line to a person all work as before;
 *   - the caller's line drops (pause): the cascade keeps the call, as it does today.
 *   - the caller's voiced audio sent to Gemini reaches call.MAX_LISTEN_SEC ('call_limit'),
 *     the same per-call budget the cascade gives Sarvam.
 * Each switch is a call event, 'call.lane' { lane: 'cascade', reason }.
 *
 * Guards on this lane:
 *   - Gemini is opened when the conductor is made. If it is not ready EARLY_GREET_MS after
 *     start (hello), the fixed greeting plays through the cascade's say/TTS path and
 *     Gemini is told (a note that asks for no reply) not to greet again.
 *   - Echo: the caller's words that are mostly the agent's own words of the last 15 s
 *     (at least 2 words, 60% or more) are not a turn: not in the transcript, not given
 *     to the tools, and tool calls they set off are refused ('lane.echo_ignored').
 *   - book_visit needs the caller's own yes (lane-tools.js); the conductor gives the
 *     tools every finished caller turn.
 *   - Emergency: Gemini says the safety line itself, then transfer_to_desk. Its audio
 *     plays out before the cascade's handoff line, which then leaves the safety line out.
 */

const realCall = require('../call');
const realBookings = require('../bookings');
const pricing = require('../pricing');
const config = require('../config');
const P = require('./prompts');
const { say: phrase } = require('../phrases');
const { createCallConductorFactory, customerView } = require('./call-conductor');
const { createGeminiLane, settingsFrom } = require('./gemini-lane');
const { createLaneTools, systemInstruction, safetyLine, DECLARATIONS, LANE_LANGS } = require('./lane-tools');

const CONNECT_MS = 6000; // Gemini not ready by then: the cascade greets instead
const ENDING_MS = 8000; // after end_call, the goodbye may take this long before we end anyway
const QUIET_AFTER_AGENT_MS = 6000; // the session's silence count is ignored this soon after our own voice
const EARLY_GREET_MS = 600; // Gemini not ready this long after hello: the fixed greeting plays through TTS
const VOICED_RMS = 300; // session.js VOICED_RMS: quieter frames are silence, not paid listening
const ECHO_MEMORY_MS = 15000; // the agent's words this recent can come back as echo
const ECHO_SHARE = 0.6; // this share of the caller's words being the agent's own: echo
const ECHO_TAIL_MS = 800; // words first heard this soon after our audio ends can still be its echo (playback and transcription lag)
const DRAIN_MAX_MS = 12000; // the longest we let Gemini's safety line play out before the handoff
const DRAIN_MARGIN_MS = 300; // the client's jitter buffer
const SAFETY_SKIP_MS = 20000; // after Gemini said the safety line, the cascade leaves it out this long

const HANDOFF_PHRASE = {
  emergency: 'handoffEmergency',
  caller_asked: 'handoffHuman',
  complaint: 'handoffComplaint',
  unsure: 'handoffUnsure',
  no_coverage: 'handoffNoCoverage',
  complex: 'handoffComplex',
  off_topic: 'handoffOffTopic',
  frustrated: 'handoffFrustrated',
};

// "Tanglish": Tamil spoken in English letters. Two of these words make a turn Tamil.
const TANGLISH = /\b(naan|naanga|enna|ennoda|enga|unga|illa|illai|irukku|iruku|irukken|irukkom|pochu|aachu|aagala|venum|vendam|venaam|sollunga|romba|konjam|udainju|odanju|panna|pannunga|varuthu|varudhu|kitta|inniki|naalaiku|vandi|seri|sari)\b/gi;

/** The caller's language from their words, or null to keep the one we have. */
function languageOf(text) {
  const t = String(text || '');
  if (/[஀-௿]/.test(t)) return 'ta';
  if (/[ऀ-ॿ]/.test(t)) return 'hi';
  if ((t.match(TANGLISH) || []).length >= 2) return 'ta';
  return null;
}

/** Words of a line, for comparing what was heard with what was said (any script). */
function wordsOf(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFC')
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean);
}

/** The loudness of a frame (RMS of PCM16), from every fourth sample (session.js frameRms). */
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

/** A line as clauses, a sentence each (as the cascade sends them). */
function sentences(text) {
  return (String(text || '').match(/[^.?!।]+[.?!।]*/g) || []).map((t) => t.trim()).filter(Boolean);
}

function withTimeout(clock, promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = clock.setTimeout(() => reject(Object.assign(new Error(`not ready in ${ms} ms`), { code: 'connect_timeout' })), ms);
    promise.then(
      (v) => {
        clock.clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clock.clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function createHybridConductorFactory(deps = {}) {
  const factory = (opts) => createHybridConductor({ ...deps, ...opts });
  factory.nativeAudio = true; // session.js: this dialogue hears the caller's audio itself
  return factory;
}

function createHybridConductor({
  session = {},
  clock,
  emit,
  desksOnline = null,
  call = realCall,
  bookings = realBookings,
  createLane = createGeminiLane,
  createFallback = createCallConductorFactory,
  env = process.env,
  log = console,
  connectMs = CONNECT_MS,
  endingMs = ENDING_MS,
  earlyGreetMs = EARLY_GREET_MS,
  maxListenSec = call && Number.isFinite(call.MAX_LISTEN_SEC) ? call.MAX_LISTEN_SEC : realCall.MAX_LISTEN_SEC,
}) {
  const send = typeof emit === 'function' ? emit : () => {};
  const timers = clock && typeof clock.setTimeout === 'function' ? clock : { setTimeout, clearTimeout, now: () => Date.now() };
  const now = () => (clock && typeof clock.now === 'function' ? clock.now() : Date.now());
  const event = (name, data) => send({ type: 'event', name, data });

  let mode = 'starting'; // starting | native | cascade | ended
  let v1 = null; // call.js's id for this call
  let lane = null;
  let tools = null;
  let fallback = null;
  let greeting = null; // call.js's greeting reply, for a cascade that has to greet
  let genId = 0; // our own reply generations
  let offset = 0; // the cascade's genIds are moved past ours
  let turn = null; // the agent's reply being heard: { genId, audio, caption, said, clause }
  let heardText = ''; // the caller's words since the agent last spoke
  let ending = null; // { timer, armed }: end_call was called
  let paused = false;
  let lastAgentAt = 0;
  let greetedEarly = false; // the fixed greeting played through TTS while Gemini connected
  let earlyGreet = null; // { genId, last }: that greeting, until it has played
  let listenedSec = 0; // the caller's voiced audio sent to Gemini (the per-call budget)
  let agentSaid = []; // { at, words }: the agent's recent words, for the echo check
  let lastTurnEcho = false; // the caller's last turn was the agent's own voice
  let heardOverAgent = false; // the caller's words now began while the agent's voice was playing
  let playEnd = 0; // when the reply audio sent so far ends playing (about)
  let emergencyAt = 0; // a tool flagged danger
  let emergencyAudio = false; // Gemini spoke after that (the safety line, we expect)
  let drainTimer = null;
  let safetySkip = null; // { until, lines }: the cascade leaves out the safety line Gemini said
  const remapped = new Map(); // cascade genId -> { lastKept, lastOrig }: a say whose last clauses were left out
  const switches = [];

  const callObj = () => (v1 ? call.getCall(v1) : null);
  const lang = () => (tools ? tools.language() : session.lang || 'en');

  /** Save the call for the desk's history and the caller's screen (as call-conductor's track). */
  function track() {
    const st = v1 && typeof call.callStatus === 'function' ? call.callStatus(v1) : null;
    if (!st || !st.agent) return;
    bookings.saveCall(st.agent, st.agent.customer ? st.agent.customer.id : null);
    event('call.view', customerView(st.agent));
  }

  function note(who, text) {
    const c = callObj();
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!c || !t) return;
    c.transcript.push({ who, text: t.slice(0, 600), at: Date.now() });
    c.updatedAt = Date.now();
    if (who === 'caller') c.turns += 1;
  }

  /* ---------- starting ---------- */

  /** The Gemini session, opened as soon as the conductor is made (its setup takes 1 to 2 s). */
  function openLane() {
    return createLane({
      lang: session.lang,
      systemInstruction: systemInstruction(session.lang),
      tools: DECLARATIONS,
      env,
      log,
      on: { audio: onLaneAudio, heard: onHeard, said: onSaid, interrupted: onInterrupted, turnComplete: onTurnComplete, toolCalls: onToolCalls, error: onLaneError, resumed: () => event('call.lane.resumed', { callId: v1 }) },
    });
  }

  /** Gemini is slow to connect: the cascade's fixed greeting, through the say/TTS path, so the caller is not met by silence. */
  function greetEarly() {
    if (mode !== 'starting' || greetedEarly || !greeting) return;
    greetedEarly = true;
    genId += 1;
    const clauses = sentences(greeting.say).map((text, clauseId) => ({ clauseId, text }));
    earlyGreet = { genId, last: clauses.length - 1 };
    send({ type: 'state', value: 'speaking' });
    send({ type: 'say', genId, promptId: 'v1.greet', lang: session.lang, lane: 'template', clauses, cache: true });
    note('assistant', greeting.say);
    rememberSaid(greeting.say);
    lastAgentAt = now();
    event('call.lane.early_greeting', { callId: v1, afterMs: earlyGreetMs });
  }

  async function start() {
    const why = cannotUseLane();
    if (why) return toCascade(why, { adopt: false });
    const customer = session.customerId ? bookings.getCustomer(session.customerId) : null;
    greeting = call.startCall({ lang: session.lang, visitor: session.visitor, customer: bookings.publicCustomer(customer) });
    v1 = greeting.callId;
    event('call.started', { callId: v1, kind: 'booking', direction: 'inbound', lane: 'gemini' });
    const c = callObj();
    c.transcript = []; // Gemini says the greeting; its own words go in the transcript
    // call.js's daily limits say no paid voice on this call: the cascade, in the browser's voice.
    if (greeting.speech === 'browser' && greeting.voiceNotice) return toCascade(greeting.voiceNotice, { adopt: true, greet: true });
    tools = createLaneTools({ callId: v1, call, bookings, onTransfer, onEnd, log });
    if (!lane) lane = openLane();
    const early = timers.setTimeout(greetEarly, earlyGreetMs);
    try {
      await withTimeout(timers, lane.ready, connectMs);
    } catch (err) {
      timers.clearTimeout(early);
      if (mode !== 'starting') return null;
      // The greeting was said already: the cascade just listens (nothing asked twice).
      return toCascade(`gemini_${err.code || 'failed'}`, { adopt: true, greet: !greetedEarly, silent: greetedEarly, detail: err.message });
    }
    timers.clearTimeout(early);
    if (mode !== 'starting') return null; // the caller left while it connected
    mode = 'native';
    send({ type: 'lane', value: 'native-audio', reason: 'gemini' });
    event('call.lane', { callId: v1, lane: 'gemini', model: lane.stats ? lane.stats.model : null, greetedEarly });
    if (greetedEarly) {
      // Into the conversation without asking for a reply: Gemini waits for the caller.
      lane.sendText(`[Our system already said the greeting to the caller: "${greeting.say}" Do not greet again. Say nothing now; wait for the caller to speak.]`, { turnComplete: false });
    } else {
      lane.sendText('[The call has connected. Say the greeting now.]');
    }
    track();
    return null;
  }

  function cannotUseLane() {
    if (!session.nativeAudio) return 'client_no_stream';
    if (session.direction === 'outbound') return 'reminder_call';
    // CARFIX_GEMINI_LANGS: which call languages Gemini takes (default all it can); the rest stay on the cascade.
    const laneLangs = String(env.CARFIX_GEMINI_LANGS || LANE_LANGS.join(',')).split(',').map((x) => x.trim());
    if (!LANE_LANGS.includes(session.lang) || !laneLangs.includes(session.lang)) return 'language_not_on_lane';
    if (!settingsFrom(env).apiKey) return 'no_gemini_key';
    return null;
  }

  /* ---------- Gemini's side of the call ---------- */

  function newTurn() {
    genId += 1;
    turn = { genId, audio: false, caption: '', said: '', clause: 0 };
    return turn;
  }

  /** The agent's words, kept 15 s for the echo check. */
  function rememberSaid(text) {
    const words = new Set(wordsOf(text));
    if (!words.size) return;
    const t = now();
    agentSaid = agentSaid.filter((x) => t - x.at < ECHO_MEMORY_MS);
    agentSaid.push({ at: t, words });
  }

  /**
   * Mostly the agent's own recent words (its voice through the caller's speaker): at least
   * 2 words, 60% or more. Echo can only begin while the agent is heard, so words that began
   * after it stopped always count, even "yes, book it" after "Shall I book it?".
   */
  function isEcho(text) {
    if (!heardOverAgent) return false;
    const words = wordsOf(text);
    if (words.length < 2) return false;
    const t = now();
    const recent = agentSaid.filter((x) => t - x.at < ECHO_MEMORY_MS);
    if (!recent.length) return false;
    const own = words.filter((w) => recent.some((x) => x.words.has(w))).length;
    return own / words.length >= ECHO_SHARE;
  }

  /** The caller's words so far are one turn: show them as final and keep them (unless they are echo). */
  function closeHeard() {
    const text = heardText.replace(/\s+/g, ' ').trim();
    heardText = '';
    if (!text) return null;
    if (isEcho(text)) {
      lastTurnEcho = true;
      log.info(`[gemini] ${String(v1 || '').slice(0, 8)} lane.echo_ignored (${wordsOf(text).length} words)`);
      event('lane.echo_ignored', { callId: v1, chars: text.length });
      return 'echo';
    }
    lastTurnEcho = false;
    note('caller', text);
    if (tools) tools.heard(text);
    send({ type: 'live', kind: 'heard', text, final: true, lang: lang() });
    event('call.turn.final', { callId: v1, chars: text.length, source: 'gemini' });
    return 'turn';
  }

  function onHeard({ text }) {
    if (mode !== 'native') return;
    if (!heardText.trim()) heardOverAgent = now() < playEnd + ECHO_TAIL_MS;
    heardText += text;
    const l = languageOf(heardText);
    if (l && tools) tools.setLanguage(l);
    send({ type: 'live', kind: 'heard', text: heardText.replace(/\s+/g, ' ').trim(), final: false, lang: lang() });
  }

  function onLaneAudio(pcm) {
    if (mode !== 'native' && mode !== 'draining') return;
    const t = turn || newTurn();
    if (!t.audio) {
      t.audio = true;
      closeHeard();
      send({ type: 'state', value: 'speaking' });
    }
    lastAgentAt = now();
    playEnd = Math.max(playEnd, lastAgentAt) + pcm.length / 32; // ms of PCM16 at 16 kHz
    if (emergencyAt) emergencyAudio = true;
    if (ending) ending.heardGoodbye = true;
    send({ type: 'live', kind: 'audio', genId: t.genId, pcm });
  }

  /** Captions go out a sentence at a time (pieces of words would show broken). */
  function flushCaption(all) {
    if (!turn) return;
    const text = turn.caption;
    const cut = all ? text.length : Math.max(...['.', '?', '!', '।', '॥'].map((p) => text.lastIndexOf(p))) + 1;
    if (cut <= 0) return;
    const part = text.slice(0, cut).replace(/\s+/g, ' ').trim();
    turn.caption = text.slice(cut);
    if (!part) return;
    turn.said = `${turn.said} ${part}`.trim();
    send({ type: 'say', genId: turn.genId, promptId: 'gemini', lang: lang(), lane: 'native-audio', clauses: [{ clauseId: turn.clause++, text: part }] });
  }

  function onSaid({ text }) {
    if (mode !== 'native' && mode !== 'draining') return;
    rememberSaid(text);
    (turn || newTurn()).caption += text;
    flushCaption(false);
  }

  function endTurn(interrupted) {
    if (!turn) return;
    flushCaption(true);
    if (turn.said) note('assistant', interrupted ? `${turn.said} …` : turn.said);
    turn = null;
  }

  function onInterrupted() {
    if (mode !== 'native' || !turn) return;
    if (turn.audio) send({ type: 'live', kind: 'clear', genId: turn.genId });
    event('call.interrupted', { callId: v1, lane: 'gemini' });
    endTurn(true);
    send({ type: 'state', value: 'listening' });
  }

  function onTurnComplete() {
    if (mode !== 'native') return;
    closeHeard();
    endTurn(false);
    send({ type: 'state', value: 'listening' });
    track();
    if (ending && ending.heardGoodbye) finishNative();
  }

  function onToolCalls(list) {
    if (mode !== 'native') return;
    closeHeard();
    if (lastTurnEcho) {
      // Set off by the agent's own voice coming back, not by the caller: nothing runs.
      for (const fc of list) {
        log.info(`[gemini] ${String(v1 || '').slice(0, 8)} lane.echo_ignored: tool ${fc.name} not run`);
        event('lane.echo_ignored', { callId: v1, tool: fc.name });
        lane.respond(fc.id, fc.name, {
          ok: false,
          error: 'echo',
          action: 'What you heard was your own voice coming back through the caller\'s speaker, not the caller. Do nothing with it. Wait for the caller.',
          say_language: lang(),
        });
      }
      return;
    }
    send({ type: 'state', value: 'processing' });
    for (const fc of list) {
      const result = tools.run(fc.name, fc.args);
      event('call.tool', { callId: v1, name: fc.name, ok: Boolean(result && result.ok) });
      if (result && result.emergency && !emergencyAt) emergencyAt = now();
      if (mode !== 'native') return; // transfer_to_desk: the cascade has the call now
      lane.respond(fc.id, fc.name, result);
    }
    track();
  }

  function onLaneError(err) {
    if (mode !== 'native') return;
    toCascade(`gemini_${err.code || 'error'}`, { adopt: true, detail: err.message });
  }

  /* ---------- what the tools ask of the call ---------- */

  function onTransfer({ reason }) {
    if (reason === 'emergency' && emergencyAt && emergencyAudio) {
      // Gemini spoke after the danger was flagged (the safety line): let it play out, then
      // the cascade's handoff, without the safety line if Gemini said it.
      mode = 'draining';
      const wait = Math.min(DRAIN_MAX_MS, Math.max(0, playEnd - now())) + DRAIN_MARGIN_MS;
      drainTimer = timers.setTimeout(() => {
        drainTimer = null;
        if (mode !== 'draining') return;
        if (safetySaid()) {
          safetySkip = { until: now() + SAFETY_SKIP_MS, lines: new Set(LANE_LANGS.map((l) => safetyLine(l))) };
          event('call.lane.safety_said', { callId: v1, by: 'gemini' });
        }
        toCascade('transfer', { adopt: true, detail: reason, keepAudio: true });
      }, wait);
      return;
    }
    endTurn(true);
    toCascade('transfer', { adopt: true, detail: reason });
  }

  /** Gemini said the safety line (most of its words, in any of our languages) since the danger was flagged. */
  function safetySaid() {
    const spoken = new Set();
    for (const x of agentSaid) if (x.at >= emergencyAt) for (const w of x.words) spoken.add(w);
    if (turn) for (const w of wordsOf(`${turn.said} ${turn.caption}`)) spoken.add(w);
    return LANE_LANGS.some((l) => {
      const words = wordsOf(safetyLine(l));
      return words.length && words.filter((w) => spoken.has(w)).length / words.length >= ECHO_SHARE;
    });
  }

  function onEnd() {
    if (ending) return;
    ending = { heardGoodbye: false, timer: timers.setTimeout(() => finishNative(), endingMs) };
  }

  /** How a call this lane finished ends, in call.js's words. */
  function outcome(c) {
    if (c.bookingsMade.length) return 'booked';
    if (c.notServed) return 'not_served';
    if (c.offer) return 'quoted';
    return 'abandoned';
  }

  function closeCall(status) {
    const c = callObj();
    if (!c || c.status !== 'in_progress') return c;
    bookings.releaseHoldsFor(c.id);
    c.offered = [];
    c.status = status;
    c.step = 'done';
    c.endedAt = Date.now();
    return c;
  }

  /** The goodbye was said (or end_call's time ran out): the call ends. */
  function finishNative(status) {
    if (mode !== 'native') return;
    mode = 'ended';
    if (ending) timers.clearTimeout(ending.timer);
    endTurn(false);
    if (lane) lane.close();
    const c = closeCall(status || outcome(callObj()));
    track();
    const reason = c ? c.status : 'abandoned';
    const caseRef = c && c.booking ? c.booking.id : null;
    event('call.ended', { callId: v1, reason, caseRef, lane: 'gemini' });
    send({ type: 'ended', reason, caseRef });
  }

  /* ---------- into the cascade ---------- */

  /** The first thing still missing, asked in call.js's own words, with call.js set to that step. */
  function nextQuestion(c) {
    const L = c.lang;
    c.misses = 0;
    if (c.status === 'handoff') return phrase(L, HANDOFF_PHRASE[c.handoffReason] || 'handoffUnsure', { brand: config.brand });
    if (c.booking || c.notServed) {
      c.step = 'anythingElse';
      c.elseAsks = 0;
      return phrase(L, 'anythingElse');
    }
    if (!c.job) {
      c.step = 'problem';
      return P.text('ask_problem', L);
    }
    if (!c.car) {
      c.step = 'car';
      return P.text('ask_car', L);
    }
    if (!c.area) {
      c.step = 'area';
      return P.text('resume_ask_area', L);
    }
    if (c.offer && !c.offer.slot) {
      const area = c.area.missing ? null : c.area;
      const found = bookings.findSlot({ city: c.area.city, area, holder: c.id });
      const held = found ? bookings.holdSlot({ slot: found, city: c.area.city, area, holder: c.id, ttlMs: 3 * 60 * 1000 }) : null;
      if (held && held.hold) c.offer.slot = { ...found, mechanicId: held.hold.mechanicId, holdId: held.hold.id };
    }
    if (c.offer && c.offer.slot) {
      // The price and the time again, as call.js says them, then "Shall I book it?".
      c.step = 'choose';
      c.noCount = 0;
      c.priceInterrupted = false;
      const job = c.offer.codes.map((code) => pricing.jobName(code, L)).join(phrase(L, 'and'));
      const cost = c.offer.kind === 'fixed' ? phrase(L, 'costFixed', { job, low: c.offer.low, high: c.offer.high }) : phrase(L, 'visitNeeded', { fee: c.offer.visitFee });
      const offer = phrase(L, c.offer.where === 'workshop' ? 'offerPickup' : 'offer', { slot: bookings.slotLabel(L, c.offer.slot) });
      return `${cost} ${offer}`;
    }
    // Everything known but no price yet: the next turn at 'area' gives the price and time.
    c.step = 'area';
    return P.text('resume_ask_area', L);
  }

  /**
   * call.js as call-conductor sees it when it adopts this call: startCall returns this
   * call (no new one) with `say` as its first line. Its restore-after-restart lookup
   * is switched off (this call is the one to carry on).
   */
  function adopted({ greet, silent = false }) {
    const c = callObj();
    // silent: the greeting was just said (early, through TTS): the cascade listens for the answer.
    const say = silent ? '' : greet ? greeting.say : nextQuestion(c);
    c.lastQuestion = c.status === 'handoff' ? c.lastQuestion : say || greeting.say;
    if (say) c.transcript.push({ who: 'assistant', text: say, at: Date.now() });
    const st = call.callStatus(v1);
    const reply = { callId: v1, lang: c.lang, say, speech: c.useSarvam ? 'sarvam' : 'browser', voiceNotice: c.useSarvam ? null : c.voiceNotice, ended: false, agent: st.agent };
    return {
      call: Object.assign({}, call, { startCall: () => reply }),
      bookings: Object.assign({}, bookings, { callsForCustomer: () => [] }),
    };
  }

  /** The cascade takes the call from here on (see the header for when). */
  function toCascade(reason, { adopt, greet = false, silent = false, detail = null, keepAudio = false }) {
    if (mode === 'cascade' || mode === 'ended') return null;
    const from = mode;
    mode = 'cascade';
    if (ending) timers.clearTimeout(ending.timer);
    if (drainTimer) timers.clearTimeout(drainTimer);
    drainTimer = null;
    if (turn && turn.audio && !keepAudio) send({ type: 'live', kind: 'clear', genId: turn.genId });
    endTurn(!keepAudio);
    closeHeard();
    if (lane) lane.close();
    offset = genId;
    switches.push({ reason, from, at: now() });
    if (from !== 'starting' || adopt) log.info(`[gemini] ${String(v1 || '').slice(0, 8)} into the cascade: ${reason}${detail ? ` (${String(detail).slice(0, 160)})` : ''}`);
    event('call.lane', { callId: v1, lane: 'cascade', reason, from, detail: detail ? String(detail).slice(0, 200) : null });
    send({ type: 'live', kind: 'cascade', reason });
    const factory = adopt && v1 ? createFallback(adopted({ greet, silent })) : createFallback({ call, bookings });
    fallback = factory({ session, clock, emit: (a) => send(shifted(withoutSafety(a))), desksOnline });
    if (paused && typeof fallback.pause === 'function') fallback.pause();
    return fallback.start();
  }

  /**
   * Gemini already said the safety line: the cascade's handoff leaves it out (no repeat).
   * A say whose last clause was left out ends at its last kept clause (onPlayback maps it back).
   */
  function withoutSafety(a) {
    if (!safetySkip || !a || a.type !== 'say' || a.lane === 'native-audio' || !Array.isArray(a.clauses)) return a;
    if (now() > safetySkip.until) {
      safetySkip = null;
      return a;
    }
    const kept = a.clauses.filter((c) => !safetySkip.lines.has(String(c.text || '').trim()));
    if (kept.length === a.clauses.length) return a;
    event('call.lane.safety_skipped', { callId: v1, genId: a.genId });
    if (!kept.length) return null; // nothing else in it: the cascade's grace timer moves on
    const lastOrig = a.clauses[a.clauses.length - 1].clauseId;
    const lastKept = kept[kept.length - 1].clauseId;
    if (lastKept !== lastOrig) remapped.set(a.genId, { lastKept, lastOrig });
    return { ...a, clauses: kept };
  }

  /** The cascade's generations come after ours. */
  function shifted(a) {
    if (!a || typeof a !== 'object' || !offset) return a;
    if ((a.type === 'say' || a.type === 'clear') && Number.isInteger(a.genId)) return { ...a, genId: a.genId + offset };
    return a;
  }

  /* ---------- the conductor interface ---------- */

  function onAudio(pcm) {
    if (mode !== 'native' || !lane) return;
    lane.push(pcm);
    // Only voiced audio counts toward the per-call budget (as session.js counts Sarvam):
    // loud enough, or while Gemini is hearing the caller's words.
    if (frameRms(pcm) <= VOICED_RMS && !heardText) return;
    const sec = pcm.length / 32000; // 16 kHz, 16-bit mono
    listenedSec += sec;
    const c = callObj();
    if (c) c.listenedSec = (c.listenedSec || 0) + sec;
    if (listenedSec < maxListenSec) return;
    log.info(`[gemini] ${String(v1 || '').slice(0, 8)} listened ${Math.round(listenedSec)} s: the cascade takes the call`);
    toCascade('call_limit', { adopt: true, detail: `${Math.round(listenedSec)} s of voiced audio` });
  }

  function onFinal(turnIn = {}) {
    if (mode === 'cascade') return fallback.onFinal(turnIn);
    if (mode !== 'native') return null;
    // A typed turn (or a key press) while Gemini has the call.
    const text = String(turnIn.text || '').trim();
    if (!text) return null;
    note('caller', text);
    lastTurnEcho = false;
    tools.heard(text);
    lane.sendText(text);
    return null;
  }

  function onSilence(level) {
    if (mode === 'cascade') return fallback.onSilence(level);
    if (mode !== 'native' || turn || ending || now() - lastAgentAt < QUIET_AFTER_AGENT_MS) return null;
    if (level >= 3) {
      onEnd();
      lane.sendText('[The caller has not answered for a long time. Say one short goodbye.]');
      return null;
    }
    lane.sendText('[The caller has been quiet. Briefly ask if they are still there.]');
    return null;
  }

  function onPlayback(x = {}) {
    if (earlyGreet && x.genId === earlyGreet.genId && (x.state === 'interrupted' || (x.state === 'ended' && x.clauseId === earlyGreet.last))) {
      earlyGreet = null;
      if (mode === 'native' && !turn) send({ type: 'state', value: 'listening' });
      return null;
    }
    if (mode !== 'cascade' || !fallback) return null;
    if (!(x.genId > offset)) return null; // one of ours
    const gen = x.genId - offset;
    const map = remapped.get(gen);
    const clauseId = map && x.state === 'ended' && x.clauseId === map.lastKept ? map.lastOrig : x.clauseId;
    return fallback.onPlayback({ ...x, genId: gen, clauseId });
  }

  function pause(info) {
    paused = true;
    if (mode === 'native' || mode === 'starting' || mode === 'draining') {
      toCascade('connection_lost', { adopt: Boolean(v1), keepAudio: mode === 'draining' });
      return;
    }
    if (fallback && typeof fallback.pause === 'function') fallback.pause(info);
  }

  function resume(info) {
    paused = false;
    send({ type: 'live', kind: 'cascade', reason: 'resumed' }); // the new socket hears with the cascade's ears
    return fallback && typeof fallback.resume === 'function' ? fallback.resume(info) : null;
  }

  async function end(reason) {
    if (mode === 'cascade') return fallback.end(reason);
    if (mode === 'ended') return null;
    mode = 'ended';
    if (ending) timers.clearTimeout(ending.timer);
    if (drainTimer) timers.clearTimeout(drainTimer);
    endTurn(true);
    closeHeard();
    if (lane) lane.close();
    const c = callObj();
    if (!c) return null;
    if (reason === 'server_restart' || reason === 'server_shutdown') {
      const st = call.callStatus(v1);
      if (st && st.agent.status === 'in_progress') bookings.saveCall({ ...st.agent, droppedBy: 'server' }, st.agent.customer ? st.agent.customer.id : null);
      bookings.releaseHoldsFor(c.id);
      return null;
    }
    // Hung up: booked if a visit was booked, else as call.js ends an unfinished call.
    closeCall(c.bookingsMade.length ? 'booked' : 'abandoned');
    track();
    return null;
  }

  // Gemini's setup takes 1 to 2 s: start it now, before start() (hello) asks for it.
  if (!cannotUseLane()) lane = openLane();

  const conductor = {
    start,
    onAudio,
    onPartial() {},
    onFinal,
    onPlayback,
    onSilence,
    onQueue: (evt) => (fallback ? fallback.onQueue(evt) : undefined),
    onLongTurn: () => (fallback ? fallback.onLongTurn() : undefined),
    pause,
    resume,
    end,
    inspect: () => ({ callId: v1, mode, switches, greetedEarly, listenedSec, lane: lane ? lane.stats : null, tools: tools ? tools.lane : null, cascade: fallback ? fallback.inspect() : null }),
  };

  return conductor;
}

module.exports = { createHybridConductorFactory, createHybridConductor, languageOf, wordsOf };
