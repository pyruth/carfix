'use strict';

/**
 * How long each turn took, stage by stage, so the slow step can be found.
 *
 * Stages of one turn (clock times in ms):
 *   lastVoice      the caller's voice stopped (speech to text's end of speech; none for typed text)
 *   final          the merged turn was handed to the conductor
 *   conductorDone  conductor.onFinal finished
 *   firstAudio     the first byte of the reply's audio was sent
 *   playedStarted  the client said the reply started playing
 *
 *   const t = createCallTiming({ callId, clock, emit });
 *   t.startTurn(turnSeq, { lastVoiceAt, finalAt })   opens a turn (and closes the one before)
 *   t.mark(stage)                                    first time only; playedStarted closes the turn
 *   t.finish()                                       the call ended: close the open turn
 *
 * A closed turn is emitted once, as the data of a `call.timing` event:
 *   { callId, turnSeq, at: { ...stages }, spans: { endpointMs, conductorMs, firstAudioMs, deliveryMs, totalMs } }
 * and its spans join a small in-memory summary: summary() -> { totalMs: { count, median, p95 }, ... },
 * and recentTurns() gives the last 50 turns (stage times only, never the caller's words).
 */

const realClock = { now: () => Date.now() };

const STAGES = ['lastVoice', 'final', 'conductorDone', 'firstAudio', 'playedStarted'];
const MAX_SAMPLES = 1000; // per span, the most recent

// Each span is [from, to]; a list of stages in "from" means the first one present.
const SPANS = {
  endpointMs: ['lastVoice', 'final'], // speech to text finishing, plus the turn hold
  conductorMs: ['final', 'conductorDone'],
  firstAudioMs: ['final', 'firstAudio'],
  deliveryMs: ['firstAudio', 'playedStarted'], // the network and the client's player
  totalMs: [['lastVoice', 'final'], 'playedStarted'], // what the caller waits for
};

const samples = new Map();
const RECENT_MAX = 50;
const recent = []; // the latest closed turns, newest last: stage times and spans, never words

function spansOf(at) {
  const out = {};
  for (const [name, [from, to]] of Object.entries(SPANS)) {
    const start = Array.isArray(from) ? from.map((s) => at[s]).find((v) => v != null) : at[from];
    if (start != null && at[to] != null) out[name] = Math.max(0, at[to] - start);
  }
  return out;
}

function record(spans) {
  for (const [name, ms] of Object.entries(spans)) {
    const list = samples.get(name) || [];
    list.push(ms);
    if (list.length > MAX_SAMPLES) list.shift();
    samples.set(name, list);
  }
}

/** Nearest-rank percentile of a sorted list. */
const percentile = (sorted, p) => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];

/** Median and 95th percentile of each span, over recent turns of every call. */
function summary() {
  const out = {};
  for (const [name, list] of samples) {
    const sorted = [...list].sort((a, b) => a - b);
    out[name] = { count: sorted.length, median: percentile(sorted, 50), p95: percentile(sorted, 95) };
  }
  return out;
}

function resetSummary() {
  samples.clear();
  recent.length = 0;
}

/** The last `n` closed turns (at most 50), newest first: { callId, turnSeq, at, spans }. */
function recentTurns(n = RECENT_MAX) {
  if (!(n > 0)) return [];
  return recent.slice(-Math.min(n, RECENT_MAX)).reverse().map((t) => ({ ...t, at: { ...t.at }, spans: { ...t.spans } }));
}

function createCallTiming({ callId, clock = realClock, emit = () => {} } = {}) {
  let turn = null;

  function close() {
    if (!turn) return;
    const { turnSeq, at } = turn;
    turn = null;
    const spans = spansOf(at);
    record(spans);
    recent.push({ callId, turnSeq, at: { ...at }, spans });
    if (recent.length > RECENT_MAX) recent.shift();
    try {
      emit({ callId, turnSeq, at, spans });
    } catch (err) {
      console.error('[timing] emit failed:', err);
    }
  }

  return {
    startTurn(turnSeq, { lastVoiceAt = null, finalAt = null } = {}) {
      close();
      const at = Object.fromEntries(STAGES.map((s) => [s, null]));
      at.lastVoice = lastVoiceAt;
      at.final = finalAt == null ? clock.now() : finalAt;
      turn = { turnSeq, at };
    },
    mark(stage) {
      if (!turn || !STAGES.includes(stage) || turn.at[stage] != null) return;
      turn.at[stage] = clock.now();
      if (stage === 'playedStarted') close();
    },
    finish: close,
    get open() {
      return turn ? turn.turnSeq : null;
    },
  };
}

module.exports = { createCallTiming, summary, recentTurns, resetSummary, STAGES };
