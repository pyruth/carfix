'use strict';

/**
 * V1's call (server/call.js) behind the conductor interface, so a call made
 * over the voice socket is the same call the three screens already show: the
 * same questions, price, time and booking, saved after every reply exactly as
 * the /api/call/* routes save it (bookings.saveCall, which tells the screens).
 *
 *   const createConductor = createCallConductorFactory();       // { call, bookings } to swap in fakes
 *   const c = createConductor({ callId, session, clock, emit, desksOnline });  // the pinned interface
 *
 * session: { customerId, phone, lang, direction, visitId, visitor }
 *   inbound:  call.startCall, with the signed-in customer (or none for an anonymous caller)
 *   outbound: the reminder call; visitId is the ring id the customer's app answered
 * desksOnline(): how many desk users are signed in now (optional; without it the queue's
 *   no-desk event does the same job a moment later).
 *
 * What this adds on top of call.js, and nothing more:
 *   - each reply goes out as one `say`, split into sentences (clauses);
 *   - an ending status (booked, quoted, not_served, done, abandoned) ends the call
 *     after its last words, with the booking id;
 *   - a handoff becomes a desk ticket (the call's desk view is the packet), then
 *     the waiting lines and "You're connected" from prompts.js;
 *   - the callback rule: when nobody is at the desk, or after the wait limit
 *     (20 minutes), the caller is told we will call back on their number, and the
 *     call ends; the desk keeps the ticket as a callback. Without a number for the
 *     caller nothing is promised: "please call us again later", and the desk sees
 *     the ticket as missed. Nobody hears "connecting you" when no desk is online;
 *   - silence is call.js's own empty turn: it asks again, then ends or hands over;
 *   - a call that may not use the paid voice today (call.js's daily limits) asks
 *     the session to use the caller's own browser voice and recognition;
 *   - fillers, CARFIX_THINKING_ACK (on by default): only for a reply that is really late.
 *     If the reply is not out 1.8 s after the caller's turn (CARFIX_FILLER_AFTER_MS), a short
 *     cached line ("Okay, one moment.", rotated); if still not out 4 s later
 *     (CARFIX_FILLER_AGAIN_MS), one "Still checking, bear with me." and no more. The reply
 *     continues the same generation after them (it never cuts one off). The caller talking
 *     again, or over a filler, stops them for that turn (startGapFill).
 *   - interruptions (edge case 20): when the caller talks over a reply, the session
 *     stops it (nothing more of it is sent) and this tells call.js which prompt was
 *     cut off, call.noteInterrupted(id, { promptKind }) when call.js has it ('choose'
 *     is the price offer). The next reply answers the new turn; the old one is never
 *     resumed.
 *   - a long description (edge case 21): onLongTurn() says "Okay, I'm listening." once,
 *     without ending the caller's turn.
 *   - a dropped line (edge case 22): pause() when the caller's socket dropped (the
 *     session keeps the call for 2 minutes), resume() when the same customer is back:
 *     "We got cut off. You were telling me about brake repair for your Creta. Shall
 *     we continue?" A short "yes" hears the question they were on again; a short "no"
 *     ends the call; anything else is an ordinary turn. After our own restart the call
 *     is gone from memory: a new inbound call from the same customer within 10 minutes
 *     (RESUME_SAVED_MS) of the saved call's last change, still in progress, starts
 *     from the saved call (bookings.savedCall) with the same line, its problem, car
 *     and area restored, and the old saved call is marked abandoned.
 *   - slot holds: released (bookings.releaseHoldsFor, when it exists) whenever the call
 *     ends, for any reason.
 *   - the caller's screen: after every reply, event 'call.view' with what the customer
 *     app shows on the call (customerView below: the step, the offer for the "Book this
 *     visit?" card, the booking, the handover). The session sends it to the caller as
 *     { type: 'call', view }. Never phone numbers, notes or the transcript.
 */

const P = require('./prompts');

// Fillers (startGapFill): the first after the caller's turn, then "still checking" lines.
const FILLERS = ['filler_1', 'filler_2', 'filler_3', 'filler_4', 'filler_5'];
const STILL_FILLERS = ['still_1', 'still_2', 'still_3'];
// Sparse on purpose: a filler on every turn annoyed the caller in live tests (13 Dec 2026).
// Only a reply that is really late gets one (3 s; was 1.8 s, which put a filler on almost every
// Claude turn and made the reply wait behind it); CARFIX_FILLER_AFTER_MS tunes it.
const msFromEnv = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
const FILL_FIRST_MS = msFromEnv('CARFIX_FILLER_AFTER_MS', 3000); // a typical Claude turn is about 2 s: no filler for it
const FILL_AGAIN_MS_DEFAULT = 5000;
const FILL_AGAIN_MS = msFromEnv('CARFIX_FILLER_AGAIN_MS', FILL_AGAIN_MS_DEFAULT);
const FILL_MAX_STILL = 1;
const config = require('../config');
const pricing = require('../pricing');
const { splitSentences } = require('../speech');

const ENDINGS = new Set(['booked', 'quoted', 'not_served', 'done', 'abandoned']);

/** The booking the call made, or the one a reminder call was about. */
const caseRefOf = (agent) => (agent && agent.booking ? agent.booking.id : (agent && agent.reminderFor) || null);

function createCallConductorFactory({ call = require('../call'), bookings = require('../bookings'), rules = require('../rules') } = {}) {
  return (opts) => createCallConductor({ ...opts, call, bookings, rules });
}

// A line driven by the queue waits for the line being heard, at most this long
// (for a client that never reports what it played).
const SPEAK_GRACE_MS = 9000;

// After our own restart, a saved call still in progress this recently is picked up again.
const RESUME_SAVED_MS = 10 * 60 * 1000;

/** call.js's promptId -> the kind of prompt it is ('v1.choose' -> 'choose'); null for our own lines. */
function promptKindOf(promptId) {
  const m = /^v1\.([a-z_]+)$/i.exec(String(promptId || ''));
  if (!m || m[1] === 'thinking_ack') return null;
  return m[1];
}

/** When a saved desk view last changed (deskView has no updatedAt; its duration runs to the last save). */
const lastChangeOf = (view) => (view.endedAt ? view.endedAt : Number(view.startedAt || 0) + Number(view.durationSec || 0) * 1000);

const shortReply = (text) => String(text || '').trim().split(/\s+/).filter(Boolean).length <= 3;

/** What the caller's own screen may show of the call (a desk view, cut down). */
function customerView(view) {
  if (!view) return null;
  const named = (x) => (x ? { name: x.name || null, given: x.given !== false } : null);
  return {
    callId: view.callId,
    kind: view.kind || 'booking',
    status: view.status,
    step: view.step,
    handoffReason: view.status === 'handoff' ? view.handoffReason || null : null,
    lang: view.languageId || null,
    job: view.job ? { name: view.job.name, kind: view.job.kind, where: view.job.where } : null,
    car: named(view.car),
    area: view.area ? { ...named(view.area), city: view.area.city || null } : null,
    offer: view.offer || null,
    booking: view.booking ? { id: view.booking.id, mechanic: view.booking.mechanic, years: view.booking.years, slot: view.booking.slot } : null,
    bookings: Array.isArray(view.bookings) ? view.bookings.map((b) => ({ id: b.id, car: b.car, slot: b.slot })) : [],
    offeredTimes: Array.isArray(view.offeredTimes) ? view.offeredTimes : [],
    urgent: Boolean(view.urgent),
    // A reminder call: what happened to the visit (kept | moved | cancelled | none), and which one.
    outcome: view.outcome || null,
    reminderFor: view.reminderFor || null,
  };
}

function createCallConductor({ session = {}, emit, clock, call, bookings, rules, desksOnline = null, resumeSavedMs = RESUME_SAVED_MS }) {
  const send = typeof emit === 'function' ? emit : () => {};
  const timers = clock && typeof clock.setTimeout === 'function' ? clock : { setTimeout, clearTimeout };
  let waitingToSay = []; // queue-driven lines held until the caller has heard the current one
  let waitTimer = null;
  let v1 = null; // call.js's id for this call
  let lang = session.lang || 'en';
  let mode = 'talk'; // talk | holding | with_person | ended
  let genId = 0;
  let speaking = null; // { genId, last } still playing
  let hasNumber = Boolean(session.phone); // a number we can ring back; the signed-in customer's is added at start
  let urgentSent = false;
  let followUps = 0;
  let agent = null; // the latest desk view of the call
  let chain = Promise.resolve();
  let gap = null; // { timer, count }: the turn now being waited on, and the fillers said in it
  let fillerTurn = 0; // rotates the fillers so the caller never hears the same one twice in a row
  let ack = null; // { genId, stopped, next }: a filler ("Okay, one moment.") said, its reply not yet
  let paused = false; // the caller's line dropped; the session keeps the call a while
  let resumePending = false; // "Shall we continue?" was asked: the next turn answers it
  let holdsReleased = false;
  const now = () => (clock && typeof clock.now === 'function' ? clock.now() : Date.now());

  /** call.js work happens one step at a time, in order. */
  const enqueue = (fn) => {
    const next = chain.then(fn);
    chain = next.catch(() => {});
    return next;
  };

  const event = (name, data) => send({ type: 'event', name, data });

  /** Save the call for the desk's history and tell the screens it changed (as index.js's track does). */
  function track(view) {
    if (view) {
      agent = view;
      bookings.saveCall(view, view.customer ? view.customer.id : null);
      event('call.view', customerView(view)); // the caller's screen: the step, the offer card, the booking
    }
    return view;
  }

  function sayClauses(promptId, clauses, { cache = false, lane = 'template', sayLang = lang } = {}) {
    if (!clauses.length) return;
    const held = ack && !ack.stopped ? ack : null;
    ack = null;
    if (held) {
      // After "Okay, one moment.": the same generation, the next clause ids, so the
      // reply plays after the acknowledgement instead of cutting it off.
      clauses = clauses.map((c, i) => ({ ...c, clauseId: held.next + i }));
      speaking = { genId: held.genId, last: held.next + clauses.length - 1, promptId };
    } else {
      genId += 1;
      speaking = { genId, last: clauses.length - 1, promptId };
    }
    if (paused) {
      speaking = null; // nobody is on the line to hear it; resume() says where we were
      return;
    }
    send({ type: 'state', value: 'speaking' });
    send({ type: 'say', genId: speaking.genId, promptId, lang: sayLang, lane, clauses, cache });
  }

  /**
   * Fillers, only for a reply that is really late: one after FILL_FIRST_MS, then at most
   * FILL_MAX_STILL "still checking" lines, FILL_AGAIN_MS apart. Cached fixed lines from
   * prompts.js, the first rotated. The reply continues the same generation after them,
   * so it never cuts one off. CARFIX_THINKING_ACK=off turns them all off.
   */
  function startGapFill(said) {
    stopGapFill();
    if (!config.thinkingAck || mode !== 'talk' || paused) return;
    const turn = { timer: null, count: 0 };
    gap = turn;
    const fire = () => {
      turn.timer = null;
      if (gap !== turn || mode !== 'talk' || paused || (ack && ack.stopped)) return;
      // The first rotates across turns; the "still" lines go in order: checking, almost, a few seconds.
      sayFiller(turn.count === 0 ? FILLERS[fillerTurn++ % FILLERS.length] : STILL_FILLERS[turn.count - 1]);
      turn.count += 1;
      if (turn.count <= FILL_MAX_STILL) turn.timer = timers.setTimeout(fire, FILL_AGAIN_MS);
    };
    turn.timer = timers.setTimeout(fire, FILL_FIRST_MS);
  }

  function stopGapFill() {
    if (gap && gap.timer) timers.clearTimeout(gap.timer);
    gap = null;
  }

  function sayFiller(id) {
    if (!ack) {
      genId += 1;
      ack = { genId, stopped: false, next: 0 };
    }
    const clauseId = ack.next;
    ack.next += 1;
    speaking = { genId: ack.genId, last: null, promptId: 'v1.thinking_ack' }; // the reply says when this generation is done
    send({ type: 'state', value: 'speaking' });
    send({ type: 'say', genId: ack.genId, promptId: 'v1.thinking_ack', lang, lane: 'template', clauses: [{ clauseId, text: P.text(id, lang) }], cache: true });
    event('call.filler', { callId: v1, id, n: clauseId });
  }

  /** One reply from call.js, sentence by sentence. */
  const sayText = (promptId, text, opts) =>
    sayClauses(promptId, splitSentences(text).map((t, clauseId) => ({ clauseId, text: t })), opts);

  /** Fixed lines from prompts.js (the hold lines exist in all five languages). */
  function sayPrompts(parts) {
    const line = P.compose(lang, parts);
    sayClauses(line.promptId, line.clauses, { cache: line.cache });
  }

  /**
   * Lines the queue asks for (still waiting, the callback statement) never cut
   * off what the caller is hearing. An emergency caller must hear "move away
   * and call 112" to the end even when the last desk leaves and the callback
   * statement is due at once.
   */
  function afterSpeaking(fn) {
    if (!speaking) return fn();
    waitingToSay.push(fn);
    if (!waitTimer) waitTimer = timers.setTimeout(saidOrTimedOut, SPEAK_GRACE_MS);
    return undefined;
  }

  function dropWaiting() {
    if (waitTimer) timers.clearTimeout(waitTimer);
    waitTimer = null;
    waitingToSay = [];
  }

  /** The current line was heard (or the grace ran out): say the next held line. */
  function saidOrTimedOut() {
    if (waitTimer) timers.clearTimeout(waitTimer);
    waitTimer = null;
    if (mode === 'ended' || mode === 'with_person') return dropWaiting();
    const next = waitingToSay.shift();
    if (!next) return undefined;
    speaking = null;
    next();
    if (waitingToSay.length) waitTimer = timers.setTimeout(saidOrTimedOut, SPEAK_GRACE_MS);
    return undefined;
  }

  /** Slot holds this call made go back to everyone (the bookings side may not have them yet). */
  function releaseHolds() {
    if (holdsReleased || !v1 || typeof bookings.releaseHoldsFor !== 'function') return;
    holdsReleased = true;
    try {
      bookings.releaseHoldsFor(v1);
    } catch {
      /* the call is ending anyway */
    }
  }

  function finish(reason, caseRef = caseRefOf(agent)) {
    if (mode === 'ended') return;
    mode = 'ended';
    stopGapFill();
    dropWaiting();
    releaseHolds();
    event('call.ended', { callId: v1, reason, caseRef });
    send({ type: 'ended', reason, caseRef });
  }

  const nobodyAtDesk = () => {
    if (typeof desksOnline !== 'function') return false; // unknown: the queue's no-desk event will tell us
    try {
      return Number(desksOnline()) === 0;
    } catch {
      return false;
    }
  };

  /**
   * The callback rule, said as a statement, then the end of the call. The ticket
   * is taken out of the queue first: as a callback when we hold the caller's
   * number, as missed when we do not (then nothing is promised).
   * `why`: 'no_desk' (nobody signed in) or 'timeout' (the wait limit).
   */
  function callBackLater(why, { safety = false } = {}) {
    const lead = safety ? [['safety']] : []; // an emergency hears what to do first, to the end
    if (!hasNumber) {
      send({ type: 'handoff_cancel', reason: 'no_desk' });
      mode = 'talk';
      sayPrompts([...lead, ['no_desk_sorry'], ['goodbye']]);
      return finish('no_desk');
    }
    send({ type: 'handoff_cancel', reason: 'callback' });
    mode = 'talk';
    sayPrompts([...lead, [why === 'timeout' ? 'callback_later_busy' : 'callback_later'], ['goodbye']]);
    return finish('callback');
  }

  const ticketFor = (view, kind = view.handoffReason || 'unsure') => ({ ticketId: v1, kind, urgent: kind === 'emergency', lang, packet: view });

  /**
   * call.js handed over while nobody is at the desk: its "connecting you" line is
   * not said. The ticket is still made (and kept as a callback) so the desk sees
   * the caller when it signs in.
   */
  function handOverToNobody(view) {
    mode = 'holding';
    const ticket = ticketFor(view);
    urgentSent = ticket.urgent;
    send({ type: 'handoff', ticket });
    event('call.handoff.queued', { callId: v1, kind: ticket.kind, urgent: ticket.urgent, desksOnline: 0 });
    return callBackLater('no_desk', { safety: ticket.urgent });
  }

  /** What to do with any reply from call.js. */
  function afterReply(reply, { greeting = false } = {}) {
    if (!reply) return finish('call_gone');
    const view = track(reply.agent);
    lang = reply.lang || lang;
    if (view.status === 'handoff' && nobodyAtDesk()) return handOverToNobody(view);
    const modelWrote = view.followUps > followUps; // call.js asked Claude's follow-up question
    followUps = view.followUps || 0;
    if (reply.say) {
      const promptId = greeting ? (view.kind === 'reminder' ? 'v1.remind_greet' : 'v1.greet') : `v1.${view.status === 'in_progress' ? view.step : view.status}`;
      let clauses = splitSentences(reply.say).map((t, clauseId) => ({ clauseId, text: t }));
      // An emergency always hears what to do right now, whether or not a person is free.
      if (view.status === 'handoff' && view.handoffReason === 'emergency') {
        const safety = P.compose(reply.lang || lang, [['safety']]).clauses;
        clauses = [...clauses, ...safety.map((c, i) => ({ clauseId: clauses.length + i, text: c.text }))];
      }
      sayClauses(promptId, clauses, { cache: greeting && view.kind !== 'reminder', lane: modelWrote ? 'model' : 'template', sayLang: reply.lang });
    } else if (view.status === 'in_progress') {
      send({ type: 'state', value: 'listening' });
    }
    if (view.status === 'handoff') return handOver(view);
    if (ENDINGS.has(view.status)) return finish(view.status, caseRefOf(view));
    return null;
  }

  /** call.js handed the call over: its connecting line was just said; now a desk ticket. */
  function handOver(view) {
    mode = 'holding';
    const ticket = ticketFor(view);
    urgentSent = ticket.urgent;
    send({ type: 'handoff', ticket });
    event('call.handoff.queued', { callId: v1, kind: ticket.kind, urgent: ticket.urgent });
  }

  /** Words while waiting for a person: an emergency moves the ticket up; anything else, reassurance. */
  function holdTurn(text) {
    lastCallerAt = Date.now();
    const u = rules.ruleUnderstand(text, 'problem');
    if (u.emergency && !u.emergencyNegated && !urgentSent) {
      urgentSent = true;
      const packet = { ...agent, handoffReason: 'emergency', urgentWhileWaiting: text.slice(0, 200) };
      send({ type: 'handoff', ticket: { ticketId: v1, kind: 'emergency', urgent: true, lang, packet } });
      event('call.urgency.confirmed', { callId: v1, whileHolding: true });
      return sayPrompts([['safety'], ['urgent_flagged']]);
    }
    return sayPrompts([['hold_reassure']]);
  }

  async function start() {
    return enqueue(() => {
      const customer = session.customerId ? bookings.getCustomer(session.customerId) : null;
      if (customer && customer.phone) hasNumber = true;
      let reply;
      if (session.direction === 'outbound') {
        // The customer's app answered a reminder ring: the same steps as /api/call/start { ringId }.
        if (!customer) return finish('signed_out', null);
        const answered = bookings.answerRing(session.visitId, customer.id);
        if (!answered || answered.error) return finish('ring_ended', null);
        reply = call.startReminderCall({ booking: answered.booking, visitor: session.visitor, customer: bookings.publicCustomer(customer) });
      } else {
        reply = call.startCall({ lang: session.lang, visitor: session.visitor, customer: bookings.publicCustomer(customer) });
      }
      v1 = reply.callId;
      event('call.started', { callId: v1, kind: reply.agent.kind, direction: session.direction || 'inbound' });
      // Our side dropped this customer's call a few minutes ago (a restart): pick it up.
      const saved = session.direction === 'outbound' || !customer ? null : droppedCallOf(customer.id);
      if (saved && restoreInto(saved)) {
        if (reply.speech === 'browser' && reply.voiceNotice) {
          send({ type: 'lane', value: 'browser-voice', reason: reply.voiceNotice, listen: 'client', speak: 'client' });
        }
        return sayResume('server_restart', saved.view.callId);
      }
      // call.js's daily limits said this call may not use the paid voice: the browser's own, both ways.
      if (reply.speech === 'browser' && reply.voiceNotice) {
        send({ type: 'lane', value: 'browser-voice', reason: reply.voiceNotice, listen: 'client', speak: 'client' });
      }
      return afterReply(reply, { greeting: true });
    });
  }

  function onFinal({ text, lang: heard, source } = {}) {
    return enqueue(async () => {
      if (mode === 'ended' || mode === 'with_person' || !v1) return null;
      const said = String(text || '').trim();
      event('call.turn.final', { callId: v1, chars: said.length, source: source || 'stt' });
      if (mode === 'holding') return holdTurn(said);
      if (resumePending) {
        resumePending = false;
        if (answerResume(said)) return null;
      }
      // "Okay", "hello", "aam" while we wait for the problem: not an answer. Stay quiet and keep listening.
      if (source !== 'typed' && typeof call.isBackchannel === 'function' && call.isBackchannel(v1, said)) {
        event('call.turn.backchannel', { callId: v1 });
        return null;
      }
      send({ type: 'state', value: 'processing' });
      startGapFill(said);
      // Only speech recognition detects a language; typed text keeps the call's own.
      let reply;
      const turnStart = Date.now();
      try {
        reply = await call.handleTurn(v1, said, source === 'stt' ? heard || null : null);
      } finally {
        stopGapFill();
      }
      decided(reply, Date.now() - turnStart);
      if (mode === 'ended') return null; // hung up while call.js was thinking
      if (ack && !(reply && reply.say)) {
        // Nothing follows the acknowledgement: its generation is done.
        if (speaking && speaking.genId === ack.genId) speaking = null;
        ack = null;
      }
      return afterReply(reply);
    });
  }

  function onSilence() {
    // Every level is call.js's own empty turn: it asks again, then ends or hands over.
    return enqueue(async () => {
      if (mode !== 'talk' || !v1) return null;
      const reply = await call.handleTurn(v1, '');
      if (mode === 'ended') return null;
      return afterReply(reply);
    });
  }

  function onQueue(evt = {}) {
    if (mode === 'ended') return;
    switch (evt.type) {
      case 'waiting':
        mode = 'holding'; // also after a person's line dropped (reason desk_lost)
        if (!holdSince) holdSince = Date.now();
        if (checkStillThere()) return;
        afterSpeaking(() => sayPrompts([evt.position > 1 ? ['still_waiting_pos', { position: evt.position }] : ['still_waiting_next']]));
        return;
      case 'callback_offer':
        // Nobody at the desk, or the wait limit: a statement, after the line being heard, then the end.
        afterSpeaking(() => {
          if (mode === 'holding') callBackLater(evt.reason === 'timeout' ? 'timeout' : 'no_desk');
        });
        return;
      case 'connected': {
        // A person is ready: no held line is worth making them wait for.
        dropWaiting();
        // The existing desk screen shows "On the call" too.
        // Taken by the desk person on the line (server/team.js knows them by their email).
        const person = evt.deskUser ? require('../team').personByEmail(evt.deskUser) : null;
        const taken = v1 ? call.takeCall(v1, person ? { id: person.id, name: person.name } : undefined) : null;
        if (taken && taken.agent) track(taken.agent);
        sayPrompts([['connected']]);
        mode = 'with_person';
        event('call.handoff.connected', { callId: v1, deskUser: evt.deskUser || null });
        return;
      }
      case 'desk_ended':
        finish('desk_ended');
        return;
      default:
    }
  }

  function onPlayback({ genId: played, clauseId, state } = {}) {
    // The caller talked over "Okay, one moment.": the reply comes as a new generation.
    if (ack && played === ack.genId && state === 'interrupted') {
      ack.stopped = true;
      stopGapFill(); // the caller is talking: no more fillers this turn
    }
    if (!speaking || played !== speaking.genId) return;
    if (state === 'interrupted') noteInterrupted(speaking.promptId);
    if (state === 'interrupted' || (state === 'ended' && clauseId === speaking.last)) {
      speaking = null;
      if (mode === 'talk') send({ type: 'state', value: 'listening' });
      if (waitingToSay.length) saidOrTimedOut();
    }
  }

  async function end(reason) {
    const wasLive = mode !== 'ended';
    mode = 'ended';
    stopGapFill();
    dropWaiting();
    if (wasLive && v1 && (reason === 'server_restart' || reason === 'server_shutdown')) {
      // Our side is going down: save the call as it is (still in progress), so the same
      // customer calling again within RESUME_SAVED_MS picks it up. Nothing is ended.
      const status = typeof call.callStatus === 'function' ? call.callStatus(v1) : null;
      const view = (status && status.agent) || agent;
      if (view && view.status === 'in_progress') track({ ...view, droppedBy: 'server' });
    } else if (wasLive && v1) {
      track(call.hangUp(v1));
    }
    releaseHolds();
  }

  /* ---------- interruptions ---------- */

  /** Tell call.js which of its prompts the caller cut off (the price offer is 'choose'). */
  function noteInterrupted(promptId) {
    const promptKind = promptKindOf(promptId);
    if (!promptKind || !v1) return;
    event('call.interrupted', { callId: v1, promptKind });
    if (typeof call.noteInterrupted !== 'function') return;
    try {
      call.noteInterrupted(v1, { promptKind });
    } catch {
      /* a note, never a reason to fail the call */
    }
  }

  /** For the developer panel: who decided this turn (rules or Claude), how long it took, and what it decided. */
  function decided(reply, ms) {
    const a = reply && reply.agent;
    if (!a) return;
    const last = (a.turnLog || []).at(-1) || {};
    event('call.turn.decided', {
      by: last.by || 'rules',
      model: last.by === 'claude' ? a.model || null : null,
      brainMs: last.ms ?? null,
      totalMs: ms,
      tokens: last.tokens || null,
      step: a.step,
      status: a.status,
      jobs: a.job ? a.job.codes || [a.job.code] : [],
      car: a.car ? a.car.name : null,
      area: a.area ? a.area.name : null,
      offer: a.offer ? { low: a.offer.low, high: a.offer.high, slot: a.offer.slot } : null,
      handoff: a.handoffReason || null,
      lang: a.languageId || lang,
      reply: reply.say ? reply.say.slice(0, 300) : '',
    });
  }

  /* ----- a caller on hold who has gone quiet (gap 10) ----- */
  let holdSince = 0;
  let lastCallerAt = 0;
  let stillThereAt = 0;
  // CARFIX_HOLD_QUIET_SEC (180) of no words from a caller on hold, then CARFIX_HOLD_ANSWER_SEC (60) to answer.
  const STILL_THERE_AFTER_MS = (Number(process.env.CARFIX_HOLD_QUIET_SEC) || 180) * 1000;
  const STILL_THERE_ANSWER_MS = (Number(process.env.CARFIX_HOLD_ANSWER_SEC) || 60) * 1000;
  /** After 3 quiet minutes on hold, ask once; no answer in a minute: a callback, and the call ends. */
  function checkStillThere() {
    const now = Date.now();
    const heardSince = Math.max(lastCallerAt, holdSince);
    if (!stillThereAt && now - heardSince >= STILL_THERE_AFTER_MS) {
      stillThereAt = now;
      event('call.hold.still_there', { callId: v1 });
      afterSpeaking(() => sayPrompts([['hold_still_there']]));
      return true;
    }
    if (stillThereAt && lastCallerAt < stillThereAt && now - stillThereAt >= STILL_THERE_ANSWER_MS) {
      event('call.hold.no_answer', { callId: v1 });
      afterSpeaking(() => {
        if (mode === 'holding') callBackLater('timeout');
      });
      return true;
    }
    if (stillThereAt && lastCallerAt >= stillThereAt) stillThereAt = 0; // they answered: ask again only after another quiet spell
    return false;
  }

  /** Speech came through with no words, twice: once per call, ask them to speak up. */
  let spokeUp = false;
  function onFaint() {
    if (mode !== 'talk' || spokeUp || paused) return;
    spokeUp = true;
    event('call.faint', { callId: v1 });
    sayPrompts([['speak_up']]);
  }

  /** A long description: one short backchannel; the caller's turn goes on. */
  function onLongTurn() {
    if (mode !== 'talk' || !v1 || paused) return;
    sayPrompts([['listening_long']]);
  }

  /* ---------- a dropped line ---------- */

  /** The caller's line dropped; the session keeps this call for a while. */
  function pause() {
    paused = true;
    stopGapFill();
    ack = null;
    speaking = null;
    dropWaiting();
    event('call.paused', { callId: v1 });
  }

  /** The same customer is back on a new socket. from: connection_lost | other_device. */
  function resume({ from = 'connection_lost' } = {}) {
    return enqueue(() => {
      paused = false;
      if (mode === 'ended' || !v1) return null;
      const status = typeof call.callStatus === 'function' ? call.callStatus(v1) : null;
      if (status && status.agent) agent = status.agent;
      return sayResume(from, null);
    });
  }

  /** "We got cut off. You were telling me about … Shall we continue?" */
  function sayResume(from, restoredFrom) {
    const view = agent || {};
    const codes = view.job ? view.job.codes || [view.job.code] : [];
    const job = codes.length ? P.joinList(lang, codes.map((c) => P.jobName(c, lang))) : null;
    const car = view.car && view.car.given !== false && view.car.name ? view.car.name : null;
    resumePending = true;
    if (mode !== 'ended') mode = 'talk';
    event('call.resumed', { callId: v1, from, restoredFrom });
    if (job && car) return sayPrompts([['resume_job_car', { job, car }]]);
    if (job) return sayPrompts([['resume_job', { job }]]);
    return sayPrompts([['resume_plain']]);
  }

  /** The answer to "Shall we continue?": yes asks the question again, no ends the call. */
  function answerResume(said) {
    if (!shortReply(said)) return false;
    const r = rules.ruleUnderstand(said, 'choose');
    if (r.emergency || r.wantsHuman || r.complaint || !r.yesNo) return false;
    if (r.yesNo === 'no') {
      track(call.hangUp(v1));
      sayPrompts([['goodbye']]);
      finish('abandoned');
      return true;
    }
    const c = typeof call.getCall === 'function' ? call.getCall(v1) : null;
    // Everything was known when it dropped: the price and time come next, from call.js.
    if (!c || c.status !== 'in_progress' || (c.step === 'area' && c.area)) return false;
    // In the language the call is in now (it may have switched since the question was asked).
    const again = typeof call.lastQuestionNow === 'function' ? call.lastQuestionNow(v1) : null;
    sayText(`v1.${c.step}`, again || c.lastQuestion || P.text('ask_problem', lang));
    return true;
  }

  /** The customer's latest saved call, if our side dropped it recently and it was still going. */
  function droppedCallOf(customerId) {
    if (typeof bookings.callsForCustomer !== 'function' || typeof bookings.savedCall !== 'function') return null;
    try {
      const latest = bookings.callsForCustomer(customerId).find((c) => c.callId !== v1);
      if (!latest || latest.status !== 'in_progress' || (latest.kind || 'booking') !== 'booking') return null;
      const saved = bookings.savedCall(latest.callId);
      if (!saved || !saved.view || saved.view.status !== 'in_progress') return null;
      // Still in memory and not saved by our going down: a call on the older web routes, not ours to take.
      if (saved.view.droppedBy !== 'server' && typeof call.getCall === 'function' && call.getCall(latest.callId)) return null;
      if (now() - lastChangeOf(saved.view) > resumeSavedMs) return null;
      if (!saved.view.job && !saved.view.problem) return null; // nothing to pick up
      return saved;
    } catch {
      return null;
    }
  }

  /**
   * Put the saved call's problem, car and area into the new call.js call and set the
   * step to the first thing still missing. call.restoreCall(id, view) is used when
   * call.js has it; otherwise the fields are set on call.getCall(id) directly.
   */
  function restoreInto(saved) {
    const view = saved.view;
    try {
      if (typeof call.restoreCall === 'function') {
        if (!call.restoreCall(v1, view)) return false;
      } else {
        const c = typeof call.getCall === 'function' ? call.getCall(v1) : null;
        if (!c) return false;
        if (view.languageId) c.lang = view.languageId;
        c.problemText = String(view.problem || '').slice(0, 400);
        c.problemSummary = view.summary || null;
        const listed = view.job ? (view.job.codes && view.job.codes.length ? view.job.codes : [view.job.code]) : [];
        const codes = listed.filter((code) => pricing.getJob(code));
        if (codes.length) {
          c.job = codes[0];
          c.jobs = [...codes];
          c.jobCodes = [...codes];
        }
        if (view.car && view.car.name) {
          c.car =
            view.car.given === false
              ? { name: 'Not given', segment: view.car.segment, known: false, missing: true }
              : { name: view.car.name, segment: view.car.segment, known: Boolean(view.car.known) };
        }
        if (view.area && view.area.name && view.area.given !== false) {
          c.area = { name: view.area.name, zone: view.area.zone || null, city: null, known: Boolean(view.area.known) };
        }
        if (Array.isArray(view.transcript)) c.transcript = view.transcript.map((t) => ({ who: t.who, text: t.text, at: now() }));
        c.misses = 0;
        if (!c.job) {
          c.step = 'problem';
          c.lastQuestion = P.text('ask_problem', c.lang);
        } else if (!c.car) {
          c.step = 'car';
          c.lastQuestion = P.text('ask_car', c.lang);
        } else {
          // With the area known, the next turn at 'area' goes straight to the price and time.
          c.step = 'area';
          c.lastQuestion = c.area ? '' : P.text('resume_ask_area', c.lang);
        }
      }
      const status = typeof call.callStatus === 'function' ? call.callStatus(v1) : null;
      track((status && status.agent) || agent);
      lang = (agent && agent.languageId) || lang;
      // The old saved call is closed: it carries on as this one.
      if (typeof call.getCall === 'function' && call.getCall(view.callId)) call.hangUp(view.callId);
      bookings.saveCall({ ...view, status: 'abandoned', resumedAs: v1 }, saved.customerId || null);
      return true;
    } catch {
      return false;
    }
  }

  return {
    start,
    onPartial() {
      // The caller is talking again: no filler may start over them this turn.
      if (gap) stopGapFill();
    },
    onFinal,
    onPlayback,
    onSilence,
    onQueue,
    onLongTurn,
    isCompleteAnswer: (text) => (v1 && typeof call.isCompleteAnswer === 'function' ? call.isCompleteAnswer(v1, text) : false),
    onFaint,
    pause,
    resume,
    end,
    inspect: () => ({ callId: v1, mode, agent, paused, resumePending }),
  };
}

module.exports = { customerView, createCallConductorFactory, createCallConductor, caseRefOf };
