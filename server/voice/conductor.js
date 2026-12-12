'use strict';

/**
 * The conductor: one per call. Text in, ordered actions out.
 *
 *   const c = createConductor({ callId, session, app, extractor, clock, playbackAcks, emit });
 *   await c.start();                       // greeting, or the outbound opening
 *   c.onPartial({ text, lang, turnSeq });  // screening flags only
 *   await c.onFinal({ text, lang, turnSeq, source });
 *   c.onPlayback({ genId, clauseId, state, playedMs });
 *   c.onSilence(level);                    // 1, 2, 3
 *   c.onQueue(evt);                        // position | waiting | callback_offer | connected | desk_ended
 *   await c.end(reason);                   // the caller hung up
 *
 * Every turn, in this order: save the words → screener → limits → understand
 * → act. Finals are handled one at a time (a second waits for the first).
 *
 * Waiting for a person: when nobody at the desk is free (the queue's wait limit,
 * or no desk signed in), the callback is a statement, not a question: "We'll
 * call you back on this number as soon as someone is free", said only after
 * the ticket is marked `callback`, and only when we hold the caller's number.
 * With no number the caller hears "please call us again later" and the ticket
 * is `missed`. `desksOnline()` (optional) lets a handoff skip "stay on the
 * line" when nobody is signed in at all. A line the queue asks for never cuts
 * off what the caller is hearing: it waits for the playback to end (or a grace
 * of about 9 s for a client that never reports).
 *
 * Hard rules kept here:
 *  1. The model never writes a price, a time or a promise. Everything the
 *     caller hears is a template from prompts.js filled by code, except one
 *     short follow-up question (and symptom labels) that passed modelSafe.
 *  2. Say after commit: "sent", "moved", "cancelled", a price, "connected" are
 *     spoken only after the app call returned success.
 *  3. The screener runs first and the words are saved before the turn cap.
 *  4. Silence never transfers or cancels anything.
 *  5. A yes is consent only as the answer to that consent question, heard by
 *     the rules, after the quotation was fully played.
 */

const P = require('./prompts');
const screener = require('./screener');
const cascade = require('./lane-cascade');
const rules = require('../rules');
const { isFailure } = require('./app-client');

const DEFAULT_MAX_TURNS = Number(process.env.CARFIX_V2_MAX_TURNS) > 0 ? Number(process.env.CARFIX_V2_MAX_TURNS) : 30;
const MAX_MISSES = 2; // failed attempts at one question before a person takes over
const MAX_OFF_TOPIC = 2;
const MAX_FRUSTRATED = 2;
const MAX_JOBS = 3;
const MAX_FOLLOW_UPS = 2;
const MAX_MODEL_FAILURES = 3; // then the call carries on with rules only
const TRANSCRIPT_IN_PACKET = 20;
const PLAYBACK_GRACE_MS = 9000; // a queue line waits this long at most for the current line to finish

// The question each pending step asks again after a miss.
const AGAIN = { problem: 'ask_problem_again', slot_pick: 'ask_slot_again' };
const HANDOFF_LEAD = {
  emergency: [['safety']],
  complaint: [['complaint_sorry']],
  not_found: [['not_found']],
  off_topic: [['off_topic']],
  unsure: [['unsure_sorry']],
  wants_human: [],
};
// Steps of the quotation flow, where a city or a new fact can change the case.
const INTAKE_STEPS = new Set(['problem', 'vehicle', 'readback', 'consent', 'what_change', 'anything_else']);

class Conductor {
  constructor({ callId, session = {}, app, extractor = null, clock, playbackAcks = false, emit, maxTurns, modelTimeoutMs, desksOnline = null, playbackGraceMs }) {
    if (!app) throw new Error('createConductor needs an app client');
    // How many people are signed in at the desk right now; absent means "unknown" (behave as if someone is).
    this.desksOnline = typeof desksOnline === 'function' ? desksOnline : null;
    this.playbackGraceMs = Number(playbackGraceMs) > 0 ? Number(playbackGraceMs) : PLAYBACK_GRACE_MS;
    this.deferred = null; // a queue line waiting for the current playback to end
    this.callId = String(callId);
    this.session = session;
    this.app = app;
    this.extractor = extractor;
    this.clock = clock || { now: () => Date.now(), setTimeout, clearTimeout };
    this.playbackAcks = Boolean(playbackAcks);
    this.emitFn = typeof emit === 'function' ? emit : () => {};
    this.maxTurns = Number(maxTurns) > 0 ? Number(maxTurns) : DEFAULT_MAX_TURNS;
    this.modelTimeoutMs = Number(modelTimeoutMs) > 0 ? Number(modelTimeoutMs) : extractor && extractor.timeoutMs ? extractor.timeoutMs : 2000;

    this.lang = P.LANGS.includes(session.lang) ? session.lang : 'en';
    this.direction = session.direction === 'outbound' ? 'outbound' : 'inbound';
    this.customerId = session.customerId || null;
    this.phone = session.phone || null;

    this.mode = 'talk'; // talk | handing_off | holding | with_person | ended
    this.stateValue = null;
    this.pending = null; // the question we are waiting on: {kind, prompt:[id, params], ...}
    this.prefix = []; // parts to say before the next reply (an answer to a question, "okay, good")
    this.genId = 0;
    this.lastSay = null;
    this.playback = new Map();
    this.transcript = [];
    this.turns = 0;
    this.turnSeq = 0;
    this.misses = 0;
    this.offTopic = 0;
    this.frustrated = 0;
    this.followUps = 0;
    this.modelFailures = 0;
    this.modelOff = false;
    this.fireChecked = false;
    this.suspected = new Set();
    this.opN = 0;
    this.eventN = 0;

    this.facts = { symptoms: [], car: null, year: null, yearSaid: null, carSaid: null, yearAsks: 0 };
    this.symptomN = 0;
    this.factsVersion = 0;
    this.corrections = [];
    this.caseId = null;
    this.caseVersion = null;
    this.intakeDirty = false;
    this.quote = null;
    this.linkSent = false;
    this.caseRef = null;
    this.outcome = null;
    this.outOfArea = false;
    this.pendingBeforeCity = null;

    this.ticket = null;
    this.queuePosition = null;
    this.visit = null;
    this.chosenSlot = null;

    this.policy = null;
    this.catalog = null;
    this.ended = false;
    this.endReason = null;
    this.crashes = 0;
    this.chain = Promise.resolve();
  }

  /* ---------- small helpers ---------- */

  now() {
    const t = this.clock.now();
    return t instanceof Date ? t.getTime() : Number(t);
  }

  iso() {
    return new Date(this.now()).toISOString();
  }

  op(cmd) {
    this.opN += 1;
    return `${this.callId}:${cmd}:${this.opN}`;
  }

  emit(action) {
    try {
      this.emitFn(action);
    } catch (err) {
      console.error(`[conductor] emit failed: ${err && err.message}`);
    }
  }

  setState(value) {
    if (this.stateValue === value) return;
    this.stateValue = value;
    this.emit({ type: 'state', value });
  }

  /** Where the call rests between replies. */
  rest() {
    if (this.ended) return;
    if (this.mode === 'holding') this.setState('holding');
    else if (this.mode === 'with_person') this.setState('with_person');
    else if (this.mode === 'talk') this.setState('listening');
  }

  event(name, data = {}) {
    this.emit({ type: 'event', name, data });
    this.eventN += 1;
    this.app.postEvents(this.callId, [{ eventId: `${this.callId}:e${this.eventN}`, at: this.iso(), type: name, callId: this.callId, ...data }]);
  }

  enqueue(fn) {
    const run = this.chain.then(() => (this.ended ? null : fn())).catch((err) => this.crash(err));
    this.chain = run;
    return run;
  }

  /** A bug in a turn: say we can't confirm, offer a person; twice, end politely. */
  crash(err) {
    console.error(`[conductor] ${this.callId}: ${(err && err.stack) || err}`);
    if (this.ended) return;
    this.crashes += 1;
    if (this.crashes >= 2 || this.mode !== 'talk') {
      this.speak([['cant_confirm'], ['goodbye']]);
      this.finish('error');
      return;
    }
    this.ask({ kind: 'offer_person', prompt: ['offer_person'] }, [['cant_confirm']]);
  }

  phaseName() {
    if (this.mode !== 'talk') return this.mode;
    return this.pending ? this.pending.kind : 'problem';
  }

  codes() {
    return this.facts.symptoms.map((s) => s.jobCode);
  }

  carSpoken(car) {
    return P.carName(car, this.lang);
  }

  when(window) {
    return P.windowText(this.lang, window, this.now());
  }

  /** The policy, fetched again if the start of the call could not get it; null if the app still cannot give it. */
  async ensurePolicy() {
    if (this.policy) return this.policy;
    const p = await this.app.getPolicy();
    if (!isFailure(p)) this.policy = p;
    return this.policy;
  }

  /** The visit fee from the policy, or null: never a default amount. */
  async visitFee() {
    const p = await this.ensurePolicy();
    return p && Number.isInteger(p.visitFeePaise) ? p.visitFeePaise : null;
  }

  /** Hours before a visit that changes are free, from the policy, or null. */
  async freeChangeHours() {
    const p = await this.ensurePolicy();
    return p && p.cutoffs && Number.isFinite(p.cutoffs.freeChangeHours) ? p.cutoffs.freeChangeHours : null;
  }

  /* ---------- speaking ---------- */

  /**
   * Say parts ([promptId, params] or {model}) after any queued prefix. Returns
   * {genId, ranges} so a caller can tell which clause ended which part.
   */
  speak(parts) {
    const all = [...this.prefix, ...parts];
    this.prefix = [];
    const c = P.compose(this.lang, all);
    if (!c.clauses.length) return null;
    this.genId += 1;
    const genId = this.genId;
    this.lastSay = { parts: all, genId };
    this.playback.set(genId, { last: c.clauses.length - 1, ended: new Set(), interrupted: false });
    if (this.playback.size > 30) this.playback.delete(this.playback.keys().next().value);
    this.transcript.push({ who: 'agent', text: c.clauses.map((x) => x.text).join(' '), genId, promptId: c.promptId, lane: c.lane, at: this.iso() });
    this.emit({ type: 'say', genId, promptId: c.promptId, lang: this.lang, lane: c.lane, clauses: c.clauses, cache: c.cache });
    this.setState('speaking');
    if (!this.playbackAcks) this.rest();
    return { genId, ranges: c.ranges };
  }

  setPending(pending) {
    if (!this.pending || !pending || this.pending.kind !== pending.kind) this.misses = 0;
    this.pending = pending;
  }

  /** Ask a question (after optional lead parts) and wait for its answer. */
  ask(pending, lead = []) {
    const res = this.speak([...lead, pending.prompt]);
    this.setPending(pending);
    return res;
  }

  /** Say the question we are waiting on again (after any prefix), without counting a miss. */
  repeatPending() {
    const p = this.pending || { kind: 'problem', prompt: ['ask_problem'] };
    this.speak([p.prompt]);
    this.setPending(p);
  }

  pendingText() {
    const p = this.pending;
    if (!p || !p.prompt) return null;
    try {
      return P.text(p.prompt[0], this.lang, p.prompt[1] || {});
    } catch {
      return null;
    }
  }

  isSpeaking() {
    if (!this.playbackAcks || !this.genId) return false;
    const pb = this.playback.get(this.genId);
    return Boolean(pb && !pb.interrupted && !pb.ended.has(pb.last));
  }

  heardFully(genId, clauseId) {
    if (!this.playbackAcks) return true;
    const pb = this.playback.get(genId);
    return Boolean(pb && pb.ended.has(clauseId));
  }

  /**
   * Run `fn` once the caller has heard the current line: at once without
   * playback acks or when nothing is playing, otherwise when the last clause
   * ends or is interrupted, or after the grace period for a client that never
   * reports. Only one line waits at a time; a callback statement is never
   * replaced by a waiting line.
   */
  whenQuiet(kind, fn) {
    if (!this.playbackAcks || !this.isSpeaking()) return fn();
    if (this.deferred && this.deferred.kind === 'callback' && kind !== 'callback') return null;
    this.cancelDeferred();
    const token = { kind, timer: null };
    token.fire = () => {
      if (this.deferred !== token) return;
      this.cancelDeferred();
      this.enqueue(fn);
    };
    token.timer = this.clock.setTimeout(token.fire, this.playbackGraceMs);
    this.deferred = token;
    return null;
  }

  cancelDeferred() {
    if (!this.deferred) return;
    this.clock.clearTimeout(this.deferred.timer);
    this.deferred = null;
  }

  /** People signed in at the desk, or null when unknown (no counter given, or it failed). */
  deskCount() {
    if (!this.desksOnline) return null;
    try {
      const n = Number(this.desksOnline());
      return Number.isFinite(n) ? n : null;
    } catch {
      return null;
    }
  }

  /** A failed attempt at the pending question; the second one goes to a person. */
  miss(text) {
    this.misses += 1;
    if (this.misses >= MAX_MISSES) return this.handoff('unsure', { trigger: text });
    const p = this.pending || { kind: 'problem', prompt: ['ask_problem'] };
    const again = AGAIN[p.kind] ? [AGAIN[p.kind]] : p.prompt;
    if (p.kind === 'consent' && this.quote) {
      this.speak([['ask_link']]);
      return null;
    }
    this.speak([again]);
    return null;
  }

  finish(reason) {
    if (this.ended) return;
    this.ended = true;
    this.mode = 'ended';
    this.endReason = reason;
    this.pending = null;
    this.cancelDeferred();
    this.event('call.ended', { reason, caseRef: this.caseRef || null, turns: this.turns, linkSent: this.linkSent });
    this.setState('ended');
    this.emit({ type: 'ended', reason, caseRef: this.caseRef || null });
  }

  /* ---------- the public interface ---------- */

  start() {
    return this.enqueue(async () => {
      this.event('call.started', { direction: this.direction, lang: this.lang, customer: Boolean(this.customerId), model: this.extractor ? this.extractor.model || 'on' : null });
      this.emit({ type: 'lane', value: 'cascade', reason: this.extractor ? 'rules_and_model' : 'rules_only' });
      if (this.direction === 'inbound') {
        // The greeting is fixed (and ends with the question), so it goes out before anything is fetched.
        this.speak([['greeting']]);
        this.setPending({ kind: 'problem', prompt: ['ask_problem'] });
      }
      const [policy, catalog] = await Promise.all([this.app.getPolicy(), this.app.getCatalog()]);
      this.policy = isFailure(policy) ? null : policy;
      this.catalog = isFailure(catalog) ? null : catalog;
      if (this.direction === 'outbound') return this.startOutbound();
      return null;
    });
  }

  onPartial({ text, turnSeq } = {}) {
    if (this.ended || this.mode === 'with_person') return;
    const s = screener.screenPartial(text);
    const key = turnSeq ?? `p${this.turnSeq + 1}`;
    if (s.suspected && !this.suspected.has(key)) {
      this.suspected.add(key);
      this.event('call.urgency.suspected', { turnSeq: turnSeq ?? null, triggerPhrase: s.triggerPhrase });
    }
  }

  onFinal(evt = {}) {
    return this.enqueue(() => this.handleFinal(evt));
  }

  onPlayback({ genId, clauseId, state } = {}) {
    const pb = this.playback.get(genId);
    if (!pb) return;
    if (state === 'ended') pb.ended.add(clauseId);
    if (state === 'interrupted') {
      pb.interrupted = true;
      pb.interruptedAt = clauseId;
    }
    if (genId === this.genId && (state === 'interrupted' || (state === 'ended' && clauseId === pb.last))) {
      this.rest();
      // The caller has heard the current line: a queue line held for it can go now.
      if (this.deferred) this.deferred.fire();
    }
  }

  onSilence(level) {
    return this.enqueue(() => this.handleSilence(Number(level)));
  }

  onQueue(evt) {
    return this.enqueue(() => this.handleQueue(evt || {}));
  }

  /** The caller hung up or the socket closed. Takes effect at once, even mid-turn. */
  async end(reason = 'caller_hung_up') {
    if (this.ended) return;
    const ticket = this.ticket;
    const mode = this.mode;
    this.finish(reason);
    if (ticket && (mode === 'holding' || mode === 'handing_off')) await this.app.setHandoffState({ ticketId: ticket.ticketId, state: 'missed' });
    else if (ticket && mode === 'with_person') await this.app.setHandoffState({ ticketId: ticket.ticketId, state: 'ended' });
  }

  /** A read-only view for tests, the text call and the desk. */
  inspect() {
    return {
      callId: this.callId,
      lang: this.lang,
      mode: this.mode,
      phase: this.phaseName(),
      pending: this.pending && { kind: this.pending.kind, promptId: this.pending.prompt && this.pending.prompt[0] },
      turns: this.turns,
      facts: JSON.parse(JSON.stringify(this.facts)),
      corrections: [...this.corrections],
      caseId: this.caseId,
      caseVersion: this.caseVersion,
      quote: this.quote,
      linkSent: this.linkSent,
      caseRef: this.caseRef,
      ticket: this.ticket,
      visit: this.visit,
      transcript: this.transcript.map((t) => ({ ...t })),
      ended: this.ended,
      endReason: this.endReason,
      modelOff: this.modelOff || !this.extractor,
    };
  }

  /* ---------- one final turn ---------- */

  async handleFinal({ text, lang, turnSeq, source } = {}) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!clean) return;
    const seq = Number.isInteger(turnSeq) ? turnSeq : this.turnSeq + 1;
    this.turnSeq = Math.max(this.turnSeq, seq);

    // 1. Save the words, whatever happens next.
    this.transcript.push({ who: 'caller', text: clean, turnSeq: seq, lang: lang || null, source: source || 'stt', at: this.iso() });
    this.event('call.turn.final', { turnSeq: seq, text: clean, lang: lang || null, source: source || 'stt', phase: this.phaseName() });
    if (this.mode === 'with_person' || this.mode === 'closing') return; // a person is talking, or the call is closing: record only
    this.setState('processing');
    this.turns += 1;

    // 2. The screener, before any limit.
    const s = screener.screen(clean, { phase: this.phaseName() });
    if (this.mode === 'holding' || this.mode === 'handing_off') return this.holdTurn(clean, s, seq);
    if (this.pending && this.pending.kind === 'emergency_check') return this.fireCheckAnswer(clean, s, seq);
    if (s.emergency && !s.emergencyNegated) return this.handoff('emergency', { trigger: clean, turnSeq: seq });
    if (s.emergency && s.emergencyNegated && !this.fireChecked) return this.askFireCheck(clean, lang, seq);
    if (s.complaint) return this.handoff('complaint', { trigger: clean, turnSeq: seq });
    if (s.wantsHuman) return this.handoff('wants_human', { trigger: clean, turnSeq: seq });

    // 3. Limits.
    if (this.turns > this.maxTurns) return this.handoff('unsure', { trigger: clean, turnSeq: seq, reason: 'turn_cap' });

    // 4. Understand.
    const u = await this.understandTurn(clean, lang, seq);
    if (this.ended || this.mode !== 'talk') return;

    // 5. Act.
    return this.act(u, clean, seq, s);
  }

  async understandTurn(text, lang, seq) {
    const factsAtStart = this.factsVersion;
    const ctx = { phase: this.phaseName(), catalog: this.catalog, nowMs: this.now(), knownCodes: this.codes(), lang: this.lang };
    const extractor = this.modelOff ? null : this.extractor;
    const u = await cascade.understand({
      text,
      ctx,
      extractor,
      clock: this.clock,
      timeoutMs: this.modelTimeoutMs,
      history: this.transcript.slice(-9, -1),
      known: { jobs: this.codes(), car: this.facts.car && this.facts.car.name, year: this.facts.year },
    });
    // A model reply belongs to the turn and the facts it was asked about; anything else is dropped.
    if (u.modelUsed && (seq !== this.turnSeq || factsAtStart !== this.factsVersion)) return cascade.readRules(text, ctx);
    if (u.modelTimedOut || u.modelFailed) {
      this.modelFailures += 1;
      if (this.modelFailures >= MAX_MODEL_FAILURES && !this.modelOff) {
        this.modelOff = true;
        this.emit({ type: 'lane', value: 'cascade', reason: 'model_off' });
        this.event('call.lane.changed', { value: 'cascade', reason: 'model_off', failures: this.modelFailures });
      }
    } else if (u.modelUsed) this.modelFailures = 0;
    this.lang = cascade.followLanguage(this.lang, lang || u.modelLanguage || u.language, text, u.languageAsked);
    return u;
  }

  /** Everything after the screener: tasks in order, then the answer to the pending question. */
  async act(u, text, seq, s) {
    // Danger, complaint or a person, heard only by the model (the screener handled the rules' ones).
    if (u.emergency && !s.emergency) return this.handoff('emergency', { trigger: text, turnSeq: seq });
    if (u.complaint && !s.complaint) return this.handoff('complaint', { trigger: text, turnSeq: seq });
    if (u.wantsHuman && !s.wantsHuman) return this.handoff('wants_human', { trigger: text, turnSeq: seq });

    const content = hasContent(u);
    if (u.repeat && !content && this.lastSay) return this.repeatLast();
    // "Kannada please": the language has switched; ask the same question in it.
    if (u.languageAsked && !content && !u.faq) return this.repeatPending();

    if (u.frustrated && !content && !u.attack) {
      this.frustrated += 1;
      if (this.frustrated >= MAX_FRUSTRATED) return this.handoff('unsure', { trigger: text });
      this.prefix.push(['sorry_trouble']);
      return this.repeatPending();
    }
    if (u.offTopic && (!content || u.attack)) {
      this.offTopic += 1;
      if (this.offTopic >= MAX_OFF_TOPIC) return this.handoff('off_topic', { trigger: text });
      this.prefix.push(['off_topic']);
      return this.repeatPending();
    }

    let kind = this.pending ? this.pending.kind : 'problem';

    // A statement about the city (quotation flow only).
    if (u.city && INTAKE_STEPS.has(kind)) {
      if (u.city.city !== 'bengaluru') return this.otherCity();
      if (this.outOfArea) {
        this.outOfArea = false;
        this.prefix.push(['back_on_track']);
        this.setPending(this.pendingBeforeCity || { kind: 'problem', prompt: ['ask_problem'] });
        kind = this.pending.kind;
        if (!content) return this.advanceOrRepeat();
      }
    }

    // Changing a booking: asked for at the start of an inbound call.
    if (this.direction === 'inbound' && (kind === 'problem' || kind === 'anything_else') && !this.facts.symptoms.length && u.bookingIntent && !carriesJob(u)) {
      return this.startBooking(u.bookingIntent, seq);
    }

    switch (kind) {
      case 'identity':
        return this.identityAnswer(u);
      case 'visit_choice':
      case 'keep_move_cancel':
        return this.visitChoiceAnswer(u, text, seq);
      case 'slot_pick':
        return this.slotAnswer(u, text);
      case 'confirm_reschedule':
        return this.rescheduleAnswer(u, text, seq);
      case 'confirm_cancel':
        return this.cancelAnswer(u, text, seq);
      case 'offer_person':
        return this.offerPersonAnswer(u, text);
      case 'anything_else':
        if (!content) {
          if (u.yesNo === 'no') {
            this.speak([['goodbye']]);
            return this.finish(this.outOfArea ? 'out_of_area' : this.outcome || 'completed');
          }
          if (u.yesNo === 'yes') return this.ask({ kind: 'problem', prompt: ['ask_help'] });
          if (u.asksPrice && this.quote) return this.speakQuoteThen([['anything_else']], { kind: 'anything_else', prompt: ['anything_else'] });
          if (u.faq) return this.answerThenRepeat(u);
          return this.miss(text);
        }
        kind = 'problem';
        this.setPending({ kind: 'problem', prompt: ['ask_problem'] });
        break;
      default:
        break;
    }

    // Corrections: add, replace or remove a problem; a new car or year.
    const changed = this.applyFacts(u, text, seq, kind);
    if (changed) await this.syncIntake(seq);
    if (this.ended || this.mode !== 'talk') return;
    if (this.facts.carSaid) return this.handoff('not_found', { trigger: text, what: 'car' });

    // Questions, with approved answers.
    if (u.faq) this.prefix.push(await this.faqPart(u.faq));
    if (this.ended || this.mode !== 'talk') return null;
    if (u.asksPrice && !this.quote && kind !== 'consent') {
      this.prefix.push([this.facts.car && this.facts.year ? 'price_after_readback' : 'price_after_car']);
    }

    // The answer to the pending question.
    switch (kind) {
      case 'problem':
      case 'vehicle':
      case 'what_change':
        if (changed) return this.advance();
        if (kind === 'problem' && u.followUp && this.followUps < MAX_FOLLOW_UPS) {
          this.followUps += 1;
          this.speak([{ model: u.followUp, id: 'model.follow_up' }]);
          this.setPending({ kind: 'problem', prompt: ['ask_problem'] });
          return null;
        }
        if (u.faq || u.asksPrice) return this.repeatPending();
        return this.miss(text);

      case 'readback':
        if (changed) return this.advance();
        if (u.yesNo === 'yes') return this.doQuote(seq);
        if (u.yesNo === 'no') return this.ask({ kind: 'what_change', prompt: ['ask_what_change'] });
        if (u.faq || u.asksPrice) return this.repeatPending();
        return this.miss(text);

      case 'consent':
        if (changed) return this.advance();
        if (u.yesNo === 'yes' && u.yesFromRules) return this.consentYes(seq);
        if (u.yesNo === 'no') {
          this.outcome = 'declined';
          return this.ask({ kind: 'anything_else', prompt: ['anything_else'] }, [['link_not_sent']]);
        }
        if (u.asksPrice && this.quote) return this.speakQuote(this.quote);
        if (u.faq) return this.repeatPending();
        return this.miss(text);

      default:
        return this.miss(text);
    }
  }

  async answerThenRepeat(u) {
    if (u.faq) this.prefix.push(await this.faqPart(u.faq));
    if (this.ended) return null;
    return this.repeatPending();
  }

  /** The approved answer to a question. The fee comes from the app's policy; without it, "I can't confirm that right now". */
  async faqPart(id) {
    if (id !== 'faq_fee') return [id];
    const fee = await this.visitFee();
    return fee === null ? ['cant_confirm'] : ['faq_fee', { fee: P.rupees(fee) }];
  }

  repeatLast() {
    if (this.pending && this.pending.kind === 'consent' && this.quote) return this.speakQuote(this.quote);
    this.speak(this.lastSay.parts);
    return null;
  }

  /* ---------- facts ---------- */

  addSymptom({ jobCode, rawPhrase, label, position, certainty, source }) {
    if (this.facts.symptoms.length >= MAX_JOBS || this.codes().includes(jobCode)) return false;
    this.symptomN += 1;
    this.facts.symptoms.push({
      id: `s${this.symptomN}`,
      rawPhrase: String(rawPhrase || '').slice(0, 200),
      jobCode,
      position: position || null,
      certainty: certainty || 'medium',
      source,
      label: label || null,
    });
    return true;
  }

  removeSymptom(code) {
    const before = this.facts.symptoms.length;
    this.facts.symptoms = this.facts.symptoms.filter((s) => s.jobCode !== code);
    return this.facts.symptoms.length !== before;
  }

  /** Apply what the caller said about the problem, the car and the year. True if anything changed. */
  applyFacts(u, text, seq, kind) {
    const f = this.facts;
    const before = JSON.stringify([this.codes(), f.car && f.car.id, f.year, f.carSaid]);
    const oldCodes = this.codes();

    if (u.ops && u.ops.length) {
      for (const op of u.ops) {
        const sym = { jobCode: op.jobCode, rawPhrase: op.rawPhrase || text, label: op.label, position: op.position || u.position, certainty: op.certainty, source: 'model' };
        if (op.op === 'remove') this.removeSymptom(op.jobCode);
        else if (op.op === 'replace') {
          f.symptoms = [];
          this.addSymptom(sym);
        } else this.addSymptom(sym);
      }
    } else {
      for (const code of u.removed) this.removeSymptom(code);
      const fresh = u.jobs.filter((c) => !this.codes().includes(c));
      // A plain "yes" with a job word in it ("yes, book the service") is an answer, not a new problem.
      const mayAdd = !f.symptoms.length || ['problem', 'vehicle', 'what_change'].includes(kind) || u.addProblem || u.change || u.yesNo === null;
      if (fresh.length && mayAdd) {
        const replace = f.symptoms.length && u.change && !u.addProblem && !u.removed.length && kind !== 'problem' && !u.car && !u.year;
        if (replace) f.symptoms = [];
        for (const code of fresh) this.addSymptom({ jobCode: code, rawPhrase: text, position: u.position, certainty: 'medium', source: 'rules' });
      }
    }

    if (u.car && (!f.car || f.car.id !== u.car.id)) {
      if (f.car) this.corrections.push({ what: 'car', from: f.car.name, to: u.car.name, turnSeq: seq });
      f.car = u.car;
      f.carSaid = null;
    } else if (u.carSaid && !f.car) {
      f.carSaid = u.carSaid;
    }
    if (u.year && u.year !== f.year) {
      if (f.year) this.corrections.push({ what: 'year', from: f.year, to: u.year, turnSeq: seq });
      f.year = u.year;
      f.yearSaid = u.year;
    }
    const newCodes = this.codes();
    if (oldCodes.length && JSON.stringify(oldCodes) !== JSON.stringify(newCodes)) {
      this.corrections.push({ what: 'symptoms', from: oldCodes, to: newCodes, turnSeq: seq });
    }

    const changed = before !== JSON.stringify([newCodes, f.car && f.car.id, f.year, f.carSaid]);
    if (changed) {
      this.factsVersion += 1;
      this.intakeDirty = true;
      this.quote = null; // any change needs a new readback and a new quote
    }
    return changed;
  }

  yearValid() {
    const { car, year } = this.facts;
    const maxYear = new Date(this.now()).getUTCFullYear() + 1;
    const [from, to] = car && Array.isArray(car.years) && car.years.length === 2 ? car.years : [1950, maxYear];
    return year >= from && year <= to;
  }

  /** Ask for whatever is still missing, then read the facts back. */
  advance() {
    const f = this.facts;
    if (f.carSaid) return this.handoff('not_found', { trigger: f.carSaid, what: 'car' });
    if (!f.symptoms.length) return this.ask({ kind: 'problem', prompt: [f.car || f.year ? 'ask_problem_next' : 'ask_problem'] });
    if (f.car && f.year && !this.yearValid()) {
      if (f.yearAsks >= 1) return this.handoff('not_found', { trigger: String(f.year), what: 'year' });
      f.yearAsks += 1;
      f.year = null;
      this.intakeDirty = true;
      return this.ask({ kind: 'vehicle', prompt: ['ask_year_again', { car: this.carSpoken(f.car) }] });
    }
    if (!f.car && !f.year) return this.ask({ kind: 'vehicle', prompt: ['ask_car_year'] });
    if (!f.car) return this.ask({ kind: 'vehicle', prompt: ['ask_car'] });
    if (!f.year) return this.ask({ kind: 'vehicle', prompt: ['ask_year', { car: this.carSpoken(f.car) }] });
    if (this.outOfArea) return this.otherCity();
    return this.readback();
  }

  advanceOrRepeat() {
    if (this.pending && ['readback', 'consent'].includes(this.pending.kind)) return this.repeatPending();
    return this.advance();
  }

  readback() {
    const f = this.facts;
    const labelled = f.symptoms.some((s) => s.label);
    const jobs = P.joinList(this.lang, f.symptoms.map((s) => s.label || P.jobName(s.jobCode, this.lang)));
    return this.ask({ kind: 'readback', prompt: ['readback', { year: f.year, car: this.carSpoken(f.car), jobs }, { modelText: labelled }] });
  }

  otherCity() {
    if (!this.outOfArea) this.pendingBeforeCity = this.pending;
    this.outOfArea = true;
    return this.ask({ kind: 'anything_else', prompt: ['anything_else'], reason: 'out_of_area' }, [['other_city']]);
  }

  /* ---------- the case in the app ---------- */

  symptomsForApp() {
    return this.facts.symptoms.map((s) => ({ id: s.id, rawPhrase: s.rawPhrase, jobCode: s.jobCode, position: s.position, certainty: s.certainty, source: s.source }));
  }

  adoptCaseVersion(current) {
    const v = typeof current === 'number' ? current : current && current.caseVersion;
    if (Number.isInteger(v)) this.caseVersion = v;
  }

  /** Send the full current facts to the app (the case is created on the first fact). */
  async syncIntake(seq) {
    const f = this.facts;
    if (!f.symptoms.length && !f.car && !f.year) return { ok: true, empty: true };
    if (this.caseId && !this.intakeDirty) return { ok: true };
    const req = () => ({
      opId: this.op('intake'),
      callId: this.callId,
      turnSeq: seq,
      ...(this.caseId ? { expectedCaseVersion: this.caseVersion } : {}),
      lang: this.lang,
      customerId: this.customerId,
      vehicle: { carId: f.car ? f.car.id : null, year: f.year || null },
      symptoms: this.symptomsForApp(),
    });
    let r = await this.app.putIntake(req());
    if (isFailure(r) && r.error === 'stale_version') {
      this.adoptCaseVersion(r.current);
      r = await this.app.putIntake(req());
    }
    if (r.ok) {
      this.caseId = r.caseId;
      this.caseVersion = r.caseVersion;
      this.intakeDirty = false;
    }
    return r;
  }

  /** After a yes to the readback: intake, quote, then speak it (only once the app returned it). */
  async doQuote(seq, attempt = 0) {
    const sync = await this.syncIntake(seq);
    if (this.ended || this.mode !== 'talk') return null;
    if (!sync.ok) return this.unavailable();
    const r = await this.app.quote({ opId: this.op('quote'), callId: this.callId, caseId: this.caseId, turnSeq: seq, expectedCaseVersion: this.caseVersion });
    if (this.ended || this.mode !== 'talk') return null;
    if (r.ok) {
      // A check needs its visit fee said: from the quote, else the policy, never a default.
      const fee = r.hasInspect ? (Number.isInteger(r.visitFeePaise) && r.visitFeePaise > 0 ? r.visitFeePaise : await this.visitFee()) : r.visitFeePaise;
      if (this.ended || this.mode !== 'talk') return null;
      if (r.hasInspect && fee === null) return this.handoff('unsure', { lead: [['cant_confirm']], trigger: this.lastCallerText(), reason: 'no_visit_fee' });
      this.quote = { ...r, feeToSay: fee };
      return this.speakQuote(this.quote);
    }
    if (r.error === 'stale_version' && attempt < 2) {
      this.adoptCaseVersion(r.current);
      this.intakeDirty = true;
      return this.doQuote(seq, attempt + 1);
    }
    if (r.error === 'not_found') return this.handoff('not_found', { trigger: this.lastCallerText(), what: r.what });
    return this.unavailable();
  }

  quoteParts(q) {
    const f = this.facts;
    const rs = P.rupees;
    const car = this.carSpoken(f.car);
    const fee = rs(q.feeToSay);
    const job = (code) => P.jobName(code, this.lang);
    if (q.lines.length === 1) {
      const l = q.lines[0];
      if (l.kind === 'fixed') {
        return [['quote_fixed_one', { year: f.year, car, job: job(l.code), price: rs(l.pricePaise), parts: rs(l.partsPaise), labour: rs(l.labourPaise) }], ['estimate_note']];
      }
      return [['quote_inspect_one', { fee, low: rs(l.lowPaise), high: rs(l.highPaise) }], ['estimate_note']];
    }
    const parts = [['quote_intro', { year: f.year, car }]];
    for (const l of q.lines) {
      if (l.kind === 'fixed') parts.push(['quote_line_fixed', { job: job(l.code), price: rs(l.pricePaise), parts: rs(l.partsPaise), labour: rs(l.labourPaise) }]);
      else parts.push(['quote_line_inspect', { job: job(l.code), low: rs(l.lowPaise), high: rs(l.highPaise) }]);
    }
    // The price table's total covers the fixed jobs only (null when there are none).
    const hasTotal = Number.isInteger(q.totalPaise) && q.totalPaise > 0;
    if (q.hasInspect && hasTotal) parts.push(['quote_total_mixed', { total: rs(q.totalPaise), fee }]);
    else if (q.hasInspect) parts.push(['quote_visit_fee', { fee }]);
    else if (hasTotal) parts.push(['quote_total', { total: rs(q.totalPaise) }]);
    parts.push(['estimate_note']);
    return parts;
  }

  /** The quotation, then the consent question. Remembers which clause ends the quotation. */
  speakQuote(q) {
    const res = this.speak([...this.quoteParts(q), ['ask_link']]);
    const askRange = res.ranges[res.ranges.length - 1];
    this.setPending({ kind: 'consent', prompt: ['ask_link'], quoteGenId: res.genId, quoteLastClause: askRange.from - 1, quoteVersion: q.quoteVersion });
    this.event('call.quote.spoken', { quoteId: q.quoteId, quoteVersion: q.quoteVersion, genId: res.genId, totalPaise: q.totalPaise, lines: q.lines.length, hasInspect: q.hasInspect });
    return null;
  }

  speakQuoteThen(tail, pending) {
    const res = this.speak([...this.quoteParts(this.quote), ...tail]);
    this.setPending(pending);
    this.event('call.quote.spoken', { quoteId: this.quote.quoteId, quoteVersion: this.quote.quoteVersion, genId: res.genId, repeat: true });
    return null;
  }

  /** A yes to "shall I send the booking link?". */
  consentYes(seq) {
    const p = this.pending;
    // The quotation was cut off before its last clause: say it again and ask again.
    if (!this.heardFully(p.quoteGenId, p.quoteLastClause)) return this.speakQuote(this.quote);
    return this.doConfirm(seq);
  }

  async doConfirm(seq, attempt = 0) {
    const consent = { promptId: 'ask_link', turnSeq: seq, at: this.iso() };
    const r = await this.app.confirm({
      opId: this.op('confirm'),
      caseId: this.caseId,
      turnSeq: seq,
      expectedCaseVersion: this.caseVersion,
      quoteVersion: this.quote.quoteVersion,
      channel: 'whatsapp',
      consent,
    });
    if (this.ended || this.mode !== 'talk') return null;
    if (r.ok) {
      // Only now: the message exists in the customer's inbox.
      this.linkSent = true;
      this.caseRef = r.caseRef;
      this.outcome = 'completed';
      this.speak([['link_sent'], ['goodbye']]);
      return this.finish('completed');
    }
    if (r.error === 'stale_version' && attempt < 2) {
      // The case moved on: send the facts again, quote again, ask again.
      this.adoptCaseVersion(r.current);
      this.intakeDirty = true;
      this.quote = null;
      return this.doQuote(seq, attempt + 1);
    }
    if (r.error === 'not_found') return this.handoff('not_found', { trigger: this.lastCallerText(), what: r.what });
    return this.unavailable();
  }

  /** The app could not confirm: say so, confirm nothing, offer a person. */
  unavailable() {
    return this.ask({ kind: 'offer_person', prompt: ['offer_person'] }, [['cant_confirm']]);
  }

  offerPersonAnswer(u, text) {
    if (u.yesNo === 'yes') return this.handoff('wants_human', { trigger: text });
    if (u.yesNo === 'no') return this.ask({ kind: 'anything_else', prompt: ['anything_else'] });
    return this.miss(text);
  }

  lastCallerText() {
    const last = [...this.transcript].reverse().find((t) => t.who === 'caller');
    return last ? last.text : '';
  }

  /* ---------- safety ---------- */

  askFireCheck(text, lang, seq) {
    this.fireChecked = true;
    const resume = this.pending || { kind: 'problem', prompt: ['ask_problem'] };
    this.ask({ kind: 'emergency_check', prompt: ['ask_fire_smoke'], resume, deferred: { text, lang, seq } });
    return null;
  }

  async fireCheckAnswer(text, s, seq) {
    const p = this.pending;
    if (s.emergency && !s.emergencyNegated) return this.handoff('emergency', { trigger: `${p.deferred.text} / ${text}`, turnSeq: seq });
    const answer = cascade.yesNoFor(rules.normalize(text), text, 'emergency_check');
    if (answer === 'no' || s.emergencyNegated) {
      // No danger: carry on with the rest of what they said before the question.
      this.setPending(p.resume);
      this.prefix.push(['carry_on']);
      const words = text.split(/\s+/).length;
      const said = words <= 3 ? p.deferred.text : `${p.deferred.text} ${text}`;
      const u = await this.understandTurn(said, p.deferred.lang, seq);
      if (this.ended || this.mode !== 'talk') return null;
      return this.act(u, said, seq, screener.screen(said, { phase: this.phaseName() }));
    }
    // A yes, or anything unclear about fire or smoke: safety first.
    return this.handoff('emergency', { trigger: `${p.deferred.text} / ${text}`, turnSeq: seq });
  }

  /* ---------- a person at the desk ---------- */

  packet(kind, urgent, trigger, lastQuestion) {
    const f = this.facts;
    return {
      callId: this.callId,
      caseId: this.caseId,
      kind,
      urgent,
      triggerPhrase: trigger,
      lang: this.lang,
      direction: this.direction,
      customerId: this.customerId,
      phone: this.phone,
      vehicle: { carId: f.car ? f.car.id : null, carName: f.car ? f.car.name : f.carSaid || null, year: f.year || f.yearSaid || null, notInTable: Boolean(f.carSaid) },
      symptoms: this.symptomsForApp(),
      corrections: [...this.corrections],
      lastQuestion,
      quoteId: this.quote ? this.quote.quoteId : null,
      visitId: this.visit ? this.visit.visitId : null,
      transcript: this.transcript.slice(-TRANSCRIPT_IN_PACKET).map((t) => ({ who: t.who, text: t.text })),
    };
  }

  /**
   * Hand the call to a person: the connecting line (the safety line first for
   * an emergency), a ticket in the app, then the wait. With nobody signed in
   * at the desk (`desksOnline()` is 0) there is no wait: the caller hears the
   * callback statement instead of "stay on the line", and the ticket stays in
   * the app for the desk to see.
   */
  async handoff(kind, { trigger = '', lead = null, turnSeq = null, what = null, reason = null } = {}) {
    if (this.ended || this.mode !== 'talk') return null;
    const urgent = kind === 'emergency';
    if (urgent) {
      if (this.isSpeaking()) this.emit({ type: 'clear', genId: this.genId });
      this.event('call.urgency.confirmed', { turnSeq, triggerPhrase: trigger.slice(0, 200) });
    }
    const lastQuestion = this.pendingText();
    const leadParts = lead || HANDOFF_LEAD[kind] || [];
    const noDesk = this.deskCount() === 0;
    this.mode = 'handing_off';
    this.pending = null;
    if (!noDesk) this.speak([...leadParts, ['to_person']]);
    else if (urgent) this.speak(leadParts); // the safety line goes out at once, on its own
    const packet = this.packet(kind, urgent, trigger.slice(0, 200), lastQuestion);
    if (what) packet.notFound = what;
    if (reason) packet.reason = reason;
    const r = await this.app.createHandoff({
      opId: this.op('handoff'),
      callId: this.callId,
      caseId: this.caseId || undefined,
      kind,
      urgent,
      triggerPhrase: packet.triggerPhrase,
      lang: this.lang,
      vehicle: packet.vehicle,
      symptoms: packet.symptoms,
      corrections: packet.corrections,
      lastQuestion: lastQuestion || undefined,
      quoteId: packet.quoteId || undefined,
      transcript: packet.transcript,
      phone: this.phone || undefined,
    });
    if (this.ended) return null;
    if (!r.ok) {
      this.mode = 'closing';
      return this.whenQuiet('close', () => {
        if (this.ended) return null;
        this.speak([...(noDesk && !urgent ? leadParts : []), ['cant_connect'], ['goodbye']]);
        return this.finish('handoff_failed');
      });
    }
    this.ticket = { ticketId: r.ticketId, kind, urgent, lang: this.lang, packet };
    if (noDesk) return this.closeWithoutDesk(urgent ? [] : leadParts);
    this.mode = 'holding';
    this.emit({ type: 'handoff', ticket: this.ticket });
    this.event('call.handoff.queued', { ticketId: r.ticketId, kind, urgent });
    this.setState('holding');
    return null;
  }

  /**
   * Nobody is signed in at the desk at the moment of a handoff. The ticket
   * stays in the app, marked `callback` (we hold the caller's number) or
   * `missed`; the caller hears the matching statement, after the safety line
   * has played to the end, and the call ends. No wait, so no `handoff` to the
   * session's queue.
   */
  async closeWithoutDesk(lead) {
    const hasPhone = Boolean(this.phone);
    const r = await this.app.setHandoffState({ ticketId: this.ticket.ticketId, state: hasPhone ? 'callback' : 'missed' });
    if (this.ended) return null;
    const promised = hasPhone && r.ok;
    this.event('call.handoff.queued', { ticketId: this.ticket.ticketId, kind: this.ticket.kind, urgent: this.ticket.urgent, desksOnline: 0, state: promised ? 'callback' : 'missed' });
    this.mode = 'closing';
    return this.whenQuiet('close', () => {
      if (this.ended) return null;
      this.speak([...lead, [promised ? 'callback_later' : 'no_desk_sorry'], ['goodbye']]);
      return this.finish(promised ? 'callback' : 'no_desk');
    });
  }

  /** A final while waiting for a person: safety still runs; "never mind" ends the wait. */
  async holdTurn(text, s, seq) {
    if (this.mode === 'handing_off') return null;
    if (s.emergency && !s.emergencyNegated) return this.escalate(text, seq);
    const u = cascade.readRules(text, { phase: 'holding', catalog: this.catalog, nowMs: this.now(), knownCodes: this.codes(), lang: this.lang });
    if (u.stopWaiting) return this.cancelWait();
    this.speak([['hold_reassure']]);
    return null;
  }

  async escalate(text, seq) {
    this.event('call.urgency.confirmed', { turnSeq: seq, triggerPhrase: text.slice(0, 200), whileHolding: true });
    if (this.ticket.urgent) {
      this.speak([['safety'], ['urgent_flagged']]);
      return null;
    }
    this.speak([['safety']]);
    const packet = { ...this.ticket.packet, kind: 'emergency', urgent: true, triggerPhrase: text.slice(0, 200), transcript: this.transcript.slice(-TRANSCRIPT_IN_PACKET).map((t) => ({ who: t.who, text: t.text })) };
    const r = await this.app.createHandoff({
      opId: this.op('handoff'),
      callId: this.callId,
      caseId: this.caseId || undefined,
      kind: 'emergency',
      urgent: true,
      triggerPhrase: packet.triggerPhrase,
      lang: this.lang,
      vehicle: packet.vehicle,
      symptoms: packet.symptoms,
      corrections: packet.corrections,
      lastQuestion: packet.lastQuestion || undefined,
      transcript: packet.transcript,
      phone: this.phone || undefined,
    });
    if (this.ended) return null;
    if (r.ok) {
      this.ticket = { ticketId: r.ticketId, kind: 'emergency', urgent: true, lang: this.lang, packet };
      this.emit({ type: 'handoff', ticket: this.ticket });
      this.speak([['urgent_flagged']]);
    } else {
      this.speak([['hold_reassure']]);
    }
    return null;
  }

  /**
   * Nobody at the desk is free (`no_desk`) or the wait reached its limit
   * (`timeout`): a statement, not a question. With the caller's number the
   * ticket becomes `callback` and the caller hears that we will call back;
   * without one (or if the app could not record it) the ticket is `missed`
   * and the caller is asked to call again. The promise is said only after the
   * app recorded it.
   */
  async callbackStatement(reason) {
    if (this.ended || this.mode !== 'holding' || !this.ticket) return null;
    const hasPhone = Boolean(this.phone);
    let promised = false;
    if (hasPhone) {
      const r = await this.app.setHandoffState({ ticketId: this.ticket.ticketId, state: 'callback' });
      promised = Boolean(r && r.ok);
    }
    if (!promised) await this.app.setHandoffState({ ticketId: this.ticket.ticketId, state: 'missed' });
    if (this.ended) return null;
    this.pending = null;
    this.emit({ type: 'handoff_cancel', reason: promised ? 'callback' : 'no_desk' });
    if (promised) this.speak([[reason === 'no_desk' ? 'callback_later' : 'callback_later_busy'], ['goodbye']]);
    else this.speak([['no_desk_sorry'], ['goodbye']]);
    return this.finish(promised ? 'callback' : 'no_desk');
  }

  async cancelWait() {
    await this.app.setHandoffState({ ticketId: this.ticket.ticketId, state: 'ended' });
    if (this.ended) return null;
    this.emit({ type: 'handoff_cancel', reason: 'caller_cancelled' });
    this.speak([['wait_cancelled'], ['goodbye']]);
    return this.finish('caller_cancelled');
  }

  async handleQueue(evt) {
    if (this.ended || !this.ticket) return null;
    if (evt.type === 'desk_ended' && (this.mode === 'holding' || this.mode === 'with_person')) {
      this.cancelDeferred();
      await this.app.setHandoffState({ ticketId: this.ticket.ticketId, state: 'ended' });
      return this.finish('desk_ended');
    }
    if (this.mode !== 'holding') return null;
    switch (evt.type) {
      case 'position':
        this.queuePosition = evt.position;
        return null;
      case 'waiting': {
        const position = Number.isInteger(evt.position) ? evt.position : this.queuePosition;
        if (Number.isInteger(position)) this.queuePosition = position;
        // Never over the top of what the caller is still hearing.
        return this.whenQuiet('waiting', () => {
          if (this.ended || this.mode !== 'holding') return null;
          const at = this.queuePosition;
          this.speak([at > 1 ? ['still_waiting_pos', { position: at }] : ['still_waiting_next']]);
          return null;
        });
      }
      case 'callback_offer': {
        const reason = evt.reason === 'no_desk' ? 'no_desk' : 'timeout';
        return this.whenQuiet('callback', () => this.callbackStatement(reason));
      }
      case 'connected': {
        // Never delayed: a line still waiting to be said is dropped.
        this.cancelDeferred();
        await this.app.setHandoffState({ ticketId: this.ticket.ticketId, state: 'connected' });
        if (this.ended) return null;
        this.pending = null;
        this.speak([['connected']]);
        this.mode = 'with_person';
        this.event('call.handoff.connected', { ticketId: this.ticket.ticketId, deskUser: evt.deskUser || null });
        this.setState('with_person');
        return null;
      }
      default:
        return null;
    }
  }

  /* ---------- silence ---------- */

  handleSilence(level) {
    if (this.ended || this.mode !== 'talk') return null; // never while waiting for or talking to a person
    if (level <= 1) {
      const p = this.pending || { kind: 'problem', prompt: ['ask_problem'] };
      this.speak([p.prompt]);
      return null;
    }
    if (level === 2) {
      this.speak([['still_there']]);
      return null;
    }
    this.speak([['silence_goodbye']]);
    return this.finish('silence');
  }

  /* ---------- changing a booking ---------- */

  async startBooking(intent, seq) {
    if (!this.customerId) return this.handoff('not_found', { lead: [['no_visit'], ['not_found']], trigger: this.lastCallerText(), what: 'visit' });
    const list = await this.app.upcomingVisits({ customerId: this.customerId });
    if (this.ended) return null;
    if (isFailure(list)) return this.unavailable();
    if (!list.length) return this.handoff('not_found', { lead: [['no_visit']], trigger: this.lastCallerText(), what: 'visit' });
    if (list.length > 1) return this.handoff('unsure', { lead: [['many_visits']], trigger: this.lastCallerText(), reason: 'several_visits' });
    const v = await this.app.getVisit(list[0].visitId);
    if (this.ended) return null;
    if (isFailure(v)) return this.unavailable();
    this.visit = v;
    return this.routeVisit(intent, [this.visitFoundPart()], 'visit_choice', seq);
  }

  visitFoundPart() {
    return ['visit_found', { car: this.carSpoken(this.visit.car), when: this.when(this.visit.window) }];
  }

  routeVisit(intent, lead, choiceKind, seq) {
    if (intent === 'reschedule') return this.offerSlots(lead);
    if (intent === 'cancel') return this.askCancel(lead);
    if (intent === 'confirm') {
      this.prefix.push(...lead);
      return this.keepVisit(seq, choiceKind);
    }
    const prompt = choiceKind === 'keep_move_cancel' ? ['ask_keep_move_cancel'] : ['ask_move_or_cancel'];
    return this.ask({ kind: choiceKind, prompt }, lead);
  }

  async startOutbound() {
    const v = this.session.visitId ? await this.app.getVisit(this.session.visitId) : { ok: false, error: 'not_found' };
    if (this.ended) return null;
    if (isFailure(v)) {
      this.speak([['outbound_open'], ['cant_confirm'], ['goodbye']]);
      return this.finish('visit_unavailable');
    }
    this.visit = v;
    // Who is calling and that it is automated; no detail until the right person answers.
    return this.ask({ kind: 'identity', prompt: ['ask_identity', { name: v.recipient.name }] }, [['outbound_open']]);
  }

  async identityAnswer(u) {
    // "Who is calling?" gets the approved answer and the question once more.
    if (u.yesNo === null && u.faq && this.misses < 1) {
      this.misses += 1;
      return this.answerThenRepeat(u);
    }
    if (u.yesNo !== 'yes') {
      this.speak([['wrong_person']]);
      return this.finish('wrong_person');
    }
    const v = await this.app.getVisit(this.visit.visitId);
    if (this.ended) return null;
    if (!isFailure(v)) this.visit = v;
    return this.ask({ kind: 'keep_move_cancel', prompt: ['ask_keep_move_cancel'] }, [this.visitFoundPart()]);
  }

  visitChoiceAnswer(u, text, seq) {
    const kind = this.pending.kind;
    let intent = u.bookingIntent;
    if (!intent && kind === 'keep_move_cancel' && (u.keep || (u.yesNo === 'yes' && u.yesFromRules))) intent = 'confirm';
    // "Yes" to "move it or cancel it?" says neither; only "confirm" confirms an inbound visit.
    if (intent === 'confirm' && kind === 'visit_choice' && !u.explicitConfirm) intent = u.keep ? null : 'unclear';
    if (intent === 'reschedule') return this.offerSlots([]);
    if (intent === 'cancel') return this.askCancel([]);
    if (intent === 'confirm') return this.keepVisit(seq, kind);
    if (intent === 'unclear') return this.miss(text);
    if (kind === 'visit_choice' && (u.keep || u.yesNo === 'no')) {
      return this.ask({ kind: 'anything_else', prompt: ['anything_else'] }, [['nothing_changed']]);
    }
    if (u.faq) return this.answerThenRepeat(u);
    return this.miss(text);
  }

  async keepVisit(seq, choiceKind) {
    const r = await this.app.visitAction({
      opId: this.op('visit'),
      visitId: this.visit.visitId,
      turnSeq: seq,
      expectedVisitVersion: this.visit.visitVersion,
      action: 'confirm',
      consent: { promptId: choiceKind === 'keep_move_cancel' ? 'ask_keep_move_cancel' : 'ask_move_or_cancel', turnSeq: seq, at: this.iso() },
    });
    if (this.ended) return null;
    if (!r.ok) return this.visitFailure(r, choiceKind);
    this.visit = { ...this.visit, visitVersion: r.visitVersion };
    this.outcome = 'completed';
    if (this.direction === 'outbound') {
      this.speak([['visit_kept'], ['goodbye']]);
      return this.finish('completed');
    }
    return this.ask({ kind: 'anything_else', prompt: ['anything_else'] }, [['visit_kept']]);
  }

  /** The app says what may be done with this visit now; anything else is refused up front. */
  allowed(action) {
    const list = this.visit && Array.isArray(this.visit.allowedActions) ? this.visit.allowedActions : [];
    return list.includes(action);
  }

  cantChange(lead) {
    return this.ask({ kind: 'offer_person', prompt: ['offer_person'] }, [...lead, ['cant_change']]);
  }

  async offerSlots(lead) {
    if (!this.allowed('reschedule')) return this.cantChange(lead);
    const slots = await this.app.visitSlots(this.visit.visitId);
    if (this.ended) return null;
    if (isFailure(slots)) {
      this.prefix.push(...lead);
      return this.unavailable();
    }
    if (!slots.length) return this.ask({ kind: 'offer_person', prompt: ['offer_person'] }, [...lead, ['no_slots']]);
    const two = slots.slice(0, 2);
    const parts = [...lead];
    const forfeit = this.visit.consequences && this.visit.consequences.lateReschedule ? this.visit.consequences.lateReschedule.forfeitPaise : 0;
    if (forfeit > 0) {
      const hours = await this.freeChangeHours();
      if (this.ended) return null;
      if (hours === null) {
        this.prefix.push(...lead);
        return this.unavailable();
      }
      parts.push(['late_fee_warning', { hours, amount: P.rupees(forfeit) }]);
    }
    const prompt = two.length === 2 ? ['offer_slots', { slot1: this.when(two[0].window), slot2: this.when(two[1].window) }] : ['offer_slot_one', { slot1: this.when(two[0].window) }];
    return this.ask({ kind: 'slot_pick', prompt, slots: two }, parts);
  }

  slotAnswer(u, text) {
    // "Actually, cancel it" while choosing a time.
    if (u.bookingIntent === 'cancel') return this.askCancel([]);
    const slots = this.pending.slots;
    // The times as we read them out first ("between 11 and 1", "the evening one"), then the rules' choice words.
    let idx = matchSlot(rules.normalize(text), slots, this.now());
    if (idx === null && (u.choice === 'option_1' || u.choice === 'earliest')) idx = 0;
    else if (idx === null && u.choice === 'option_2' && slots.length > 1) idx = 1;
    if (idx === null && slots.length === 1 && u.yesNo === 'yes') idx = 0;
    if (idx === null && u.yesNo === 'no') return this.ask({ kind: 'anything_else', prompt: ['anything_else'] }, [['nothing_changed']]);
    if (idx === null || !slots[idx]) return this.miss(text);
    this.chosenSlot = slots[idx];
    return this.ask({ kind: 'confirm_reschedule', prompt: ['confirm_reschedule', { car: this.carSpoken(this.visit.car), when: this.when(this.chosenSlot.window) }] });
  }

  async rescheduleAnswer(u, text, seq) {
    if (u.bookingIntent === 'cancel') return this.askCancel([]);
    if (u.yesNo === 'no') return this.ask({ kind: 'anything_else', prompt: ['anything_else'] }, [['nothing_changed']]);
    if (!(u.yesNo === 'yes' && u.yesFromRules)) return this.miss(text);
    const slot = this.chosenSlot;
    const r = await this.app.visitAction({
      opId: this.op('visit'),
      visitId: this.visit.visitId,
      turnSeq: seq,
      expectedVisitVersion: this.visit.visitVersion,
      action: 'reschedule',
      slotId: slot.slotId,
      consent: { promptId: 'confirm_reschedule', turnSeq: seq, at: this.iso() },
    });
    if (this.ended) return null;
    if (!r.ok) return this.visitFailure(r, this.direction === 'outbound' ? 'keep_move_cancel' : 'visit_choice');
    this.visit = { ...this.visit, visitVersion: r.visitVersion, window: r.window || slot.window };
    this.outcome = 'completed';
    return this.ask({ kind: 'anything_else', prompt: ['anything_else'] }, [['rescheduled', { when: this.when(this.visit.window) }]]);
  }

  async askCancel(lead) {
    if (!this.allowed('cancel')) return this.cantChange(lead);
    const retained = this.visit.consequences && this.visit.consequences.cancel ? this.visit.consequences.cancel.retainedPaise : 0;
    const parts = [...lead, ['confirm_cancel', { car: this.carSpoken(this.visit.car), when: this.when(this.visit.window) }]];
    if (retained > 0) {
      const hours = await this.freeChangeHours();
      if (this.ended) return null;
      if (hours === null) {
        this.prefix.push(...lead);
        return this.unavailable();
      }
      parts.push(['late_fee_warning', { hours, amount: P.rupees(retained) }]);
    } else parts.push(['cancel_free']);
    return this.ask({ kind: 'confirm_cancel', prompt: ['ask_cancel'] }, parts);
  }

  async cancelAnswer(u, text, seq) {
    if (u.yesNo === 'no') return this.ask({ kind: 'anything_else', prompt: ['anything_else'] }, [['nothing_changed']]);
    if (!(u.yesNo === 'yes' && u.yesFromRules)) return this.miss(text);
    const r = await this.app.visitAction({
      opId: this.op('visit'),
      visitId: this.visit.visitId,
      turnSeq: seq,
      expectedVisitVersion: this.visit.visitVersion,
      action: 'cancel',
      consent: { promptId: 'ask_cancel', turnSeq: seq, at: this.iso() },
    });
    if (this.ended) return null;
    if (!r.ok) return this.visitFailure(r, this.direction === 'outbound' ? 'keep_move_cancel' : 'visit_choice');
    this.visit = { ...this.visit, visitVersion: r.visitVersion, state: 'cancelled' };
    this.outcome = 'completed';
    return this.ask({ kind: 'anything_else', prompt: ['anything_else'] }, [['cancelled']]);
  }

  /** A visit command failed: say only what is true, then offer a way on. */
  async visitFailure(r, choiceKind) {
    if (r.error === 'not_allowed') {
      if (Array.isArray(r.allowedActions)) this.visit = { ...this.visit, allowedActions: r.allowedActions };
      return this.cantChange([]);
    }
    if (r.error === 'stale_version') {
      // The visit changed elsewhere: fetch it again, state it again, ask again.
      const v = await this.app.getVisit(this.visit.visitId);
      if (this.ended) return null;
      if (isFailure(v)) return this.unavailable();
      this.visit = v;
      return this.routeVisit(null, [this.visitFoundPart()], choiceKind, null);
    }
    if (r.error === 'not_found') return this.handoff('not_found', { trigger: this.lastCallerText(), what: 'visit' });
    return this.unavailable();
  }
}

/* ---------- helpers ---------- */

/** The turn names a job or a symptom (by the rules or the model). */
function carriesJob(u) {
  return Boolean((u.jobs && u.jobs.length) || (u.ops && u.ops.length));
}

function hasContent(u) {
  return Boolean(
    (u.jobs && u.jobs.length) ||
      (u.ops && u.ops.length) ||
      (u.removed && u.removed.length) ||
      u.car ||
      u.year ||
      u.carSaid ||
      u.bookingIntent,
  );
}

const DAY_WORDS = [
  [2, /\bday after\b|parso|परसों|ನಾಡಿದ್ದು|நாளை மறுநாள்|ఎల్లుండి/],
  [1, /\btomorrow\b|\bkal\b|कल|ನಾಳೆ|\bnaale\b|நாளை|\bnaalai|రేపు|\brepu\b/],
  [0, /\btoday\b|\baaj\b|आज|ಇಂದು|ಇವತ್ತು|இன்று|இன்னைக்கு|ఈరోజు/],
];
const PART_WORDS = [
  ['morning', cascade.makeList(['morning', 'subah', 'kaalai', 'podduna', 'bellige', 'सुबह', 'ಬೆಳಿಗ್ಗೆ', 'ಬೆಳಗ್ಗೆ', 'காலை', 'ఉదయం'])],
  ['afternoon', cascade.makeList(['afternoon', 'noon', 'dopahar', 'madhiyam', 'madhyana', 'दोपहर', 'ಮಧ್ಯಾಹ್ನ', 'மதியம்', 'మధ్యాహ్నం'])],
  ['evening', cascade.makeList(['evening', 'shaam', 'sham', 'sanje', 'saayangalam', 'sayantram', 'शाम', 'ಸಂಜೆ', 'மாலை', 'சாயங்காலம்', 'సాయంత్రం'])],
];
// "The first one", "the earlier", "the later one" (other scripts come through the rules' choice words).
const FIRST_SLOT = /(^|\s)(first|1st|earlier|earliest|former|pehla|pahla|pehle wala)(\s|$)/;
const SECOND_SLOT = /(^|\s)(second|2nd|later|latter|last|dusra|doosra|dusre wala)(\s|$)/;
const HOUR_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
// "One" is a time only next to a time word ("between eleven and one", "one o'clock"), not in "the first one".
const TIME_BEFORE = new Set(['at', 'and', 'to', 'till', 'until', 'from', 'between', 'by', 'around', 'after', 'before']);
const TIME_AFTER = new Set(['o', 'oclock', 'pm', 'am', 'baje', 'bajkar', 'mani', 'gante', 'gantalu']);

const h12 = (h) => ((h + 11) % 12) + 1;
const partOf = (hour) => (hour < 12 ? 'morning' : hour < 16 ? 'afternoon' : 'evening');

/** The clock hours said, in order: digits (1 to 23, as 12-hour) and English number words. */
function hoursIn(norm) {
  const words = norm.split(' ');
  const out = [];
  words.forEach((w, i) => {
    let n = null;
    if (/^\d{1,2}$/.test(w)) n = Number(w);
    else if (HOUR_WORDS[w] && (w !== 'one' || TIME_BEFORE.has(words[i - 1]) || TIME_AFTER.has(words[i + 1]))) n = HOUR_WORDS[w];
    if (n !== null && n >= 1 && n <= 23) out.push(n > 12 ? n - 12 : n);
  });
  return out;
}

/**
 * Which of the offered slots the caller named, or null. Read the way we say
 * them: "the first one" / "the later one", a day ("tomorrow"), a part of the
 * day ("the evening one"), and hours. Two hours said together ("between 11
 * and 1") must be a slot's start and end, because the windows we offer often
 * touch (11 to 1, 1 to 3); one hour picks the slot that starts at it, else the
 * one that ends at it.
 */
function matchSlot(norm, slots, nowMs) {
  const today = P.istParts(nowMs).day;
  const info = slots.map((s) => {
    const a = P.istParts(Date.parse(s.window.start));
    const b = P.istParts(Date.parse(s.window.end));
    return { offset: a.day - today, hour: a.hour, start12: h12(a.hour), end12: h12(b.hour) };
  });
  let cands = info.map((_, i) => i);
  let said = false;
  const first = FIRST_SLOT.test(norm);
  const second = SECOND_SLOT.test(norm);
  if (first !== second) {
    said = true;
    const want = first ? 0 : slots.length - 1;
    cands = cands.filter((i) => i === want);
  }
  const day = DAY_WORDS.find(([, re]) => re.test(norm));
  if (day) {
    said = true;
    cands = cands.filter((i) => info[i].offset === day[0]);
  }
  const part = PART_WORDS.find(([, find]) => find(norm));
  if (part) {
    said = true;
    cands = cands.filter((i) => partOf(info[i].hour) === part[0]);
  }
  const hours = hoursIn(norm);
  if (hours.length) {
    said = true;
    const pairs = new Set();
    for (let k = 0; k + 1 < hours.length; k++) for (const i of cands) if (info[i].start12 === hours[k] && info[i].end12 === hours[k + 1]) pairs.add(i);
    if (pairs.size) cands = [...pairs];
    else {
      const starts = cands.filter((i) => hours.includes(info[i].start12));
      cands = starts.length ? starts : cands.filter((i) => hours.includes(info[i].end12));
    }
  }
  if (!said) return null;
  return cands.length === 1 ? cands[0] : null;
}

function createConductor(opts) {
  return new Conductor(opts);
}

/**
 * For the WebSocket session, which passes only {callId, session, clock, emit}:
 * bind the app, the extractor and the rest once.
 *
 *   createConductor: createConductorFactory({ app, extractor, playbackAcks: true })
 */
function createConductorFactory(defaults = {}) {
  return (opts = {}) => new Conductor({ ...defaults, ...opts });
}

module.exports = { createConductor, createConductorFactory, Conductor, matchSlot, DEFAULT_MAX_TURNS };
