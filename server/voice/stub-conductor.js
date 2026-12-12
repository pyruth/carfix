'use strict';

/**
 * A stand-in conductor, so the voice socket can be tried and tested before the
 * real dialogue engine (conductor.js) exists. It has the same interface and
 * speaks English only:
 *
 *   start()             greets (inbound) or opens an outbound call
 *   "person", "human"   hands the call to the desk
 *   "emergency", "fire", "smoke"   an urgent handoff
 *   "bye"               says goodbye and ends the call
 *   anything else       "You said: ..."
 *   silence 1, 2, 3     asks, asks again, then ends the call
 *   desk queue          a waiting line every tick; at the wait limit, or with
 *                       nobody at the desk, "we'll call you back on this number"
 *                       (or, with no number, "please call us again later") and
 *                       the end of the call
 *
 * Every say is a new genId; clauses are numbered from 0.
 */

const P = require('./prompts');

function createConductor({ callId, session = {}, emit }) {
  let genId = 0;
  let speaking = null; // { genId, lastClauseId } still playing
  let holding = false;
  let over = false;

  function say(promptId, texts, { cache = false, lane = 'template' } = {}) {
    genId += 1;
    const clauses = texts.map((text, clauseId) => ({ clauseId, text }));
    speaking = { genId, lastClauseId: clauses.length - 1 };
    emit({ type: 'state', value: 'speaking' });
    emit({ type: 'say', genId, promptId, lang: 'en', lane, clauses, cache });
  }

  function end(reason, caseRef = null) {
    over = true;
    emit({ type: 'ended', reason, caseRef });
  }

  function handoff(kind, urgent, text) {
    holding = true;
    emit({
      type: 'handoff',
      ticket: { kind, urgent, lang: session.lang, packet: { callId, triggerPhrase: text.slice(0, 200), lang: session.lang } },
    });
  }

  /** The callback rule: a statement, then the end of the call. Nothing is promised without a number. */
  function callBackLater(reason) {
    holding = false;
    const known = Boolean(session.phone);
    emit({ type: 'handoff_cancel', reason: known ? 'callback' : 'no_desk' });
    const parts = known ? [[reason === 'timeout' ? 'callback_later_busy' : 'callback_later'], ['goodbye']] : [['no_desk_sorry'], ['goodbye']];
    const line = P.compose('en', parts);
    say(line.promptId, line.clauses.map((c) => c.text), { cache: true });
    end(known ? 'callback' : 'no_desk');
  }

  return {
    async start() {
      emit({ type: 'event', name: 'call.started', data: { callId, direction: session.direction || 'inbound' } });
      if (session.direction === 'outbound') {
        say('outbound_open', ['Hello, this is CarFix calling about your visit.', 'Is now a good time?']);
      } else {
        say('greet', ['Hello, this is CarFix, a test line.', 'Say something, and I will repeat it.'], { cache: true });
      }
    },

    onPartial() {},

    async onFinal({ text, turnSeq }) {
      if (over) return;
      emit({ type: 'event', name: 'call.turn.final', data: { turnSeq, chars: text.length } });
      if (holding) return;
      emit({ type: 'state', value: 'processing' });
      if (/\b(emergency|fire|smoke)\b/i.test(text)) {
        say('urgent_handoff', ['Please move away from the car.', 'I am connecting you to a person now.'], { cache: true });
        return handoff('emergency', true, text);
      }
      if (/\b(person|human|someone|agent)\b/i.test(text)) {
        say('handoff', ['I will connect you to a person on our team.', 'Please stay on the line.'], { cache: true });
        return handoff('wants_human', false, text);
      }
      if (/\b(bye|goodbye)\b/i.test(text)) {
        say('goodbye', ['Thank you for calling. Goodbye.'], { cache: true });
        return end('caller_done');
      }
      say('echo', [`You said: ${text.replace(/[.?!।]+$/, '')}.`, 'Anything else?'], { lane: 'model' });
    },

    onPlayback({ genId: played, clauseId, state }) {
      if (!speaking || played !== speaking.genId) return;
      if (state === 'interrupted' || (state === 'ended' && clauseId === speaking.lastClauseId)) {
        speaking = null;
        if (!holding && !over) emit({ type: 'state', value: 'listening' });
      }
    },

    onSilence(level) {
      if (over) return;
      if (level === 1) say('silence_1', ['Are you still there?'], { cache: true });
      if (level === 2) say('silence_2', ['I cannot hear you. You can also type your answer.'], { cache: true });
      if (level >= 3) {
        say('silence_3', ['I will end the call now. Please call again any time.'], { cache: true });
        end('silence');
      }
    },

    onQueue(evt) {
      if (over) return;
      if (evt.type === 'waiting') {
        say('hold_waiting', [`Our team is still busy with another caller. You are number ${evt.position}. Please stay on the line.`]);
      } else if (evt.type === 'callback_offer') {
        callBackLater(evt.reason);
      } else if (evt.type === 'desk_ended') {
        holding = false;
        say('after_person', ['Is there anything else I can help with?'], { cache: true });
      }
    },

    async end() {
      over = true;
    },
  };
}

module.exports = { createConductor };
