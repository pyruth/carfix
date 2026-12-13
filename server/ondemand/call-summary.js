'use strict';

/**
 * One call summary per on-demand call (contracts/ondemand.md section 10), for the
 * desk's voice learning archive (W6).
 *
 *   const sum = createCallSummary({ callId, jobId, lang, kind, service, clock, publish?, translate? });
 *   sum.agent(text, en)                       an agent line (en: the same line in English)
 *   sum.caller(text, { lane, en, stage })     a caller turn: lane 'rules' | 'claude' | null (not understood)
 *   sum.screen(text)                          something done on the screen ("Tapped: Exide ...")
 *   sum.count(name)                           sayAgain, silences, fallbackReplies, claudeTimeouts, sttFailures, reconnects
 *   sum.firstWord(ms)                         the agent's own measure of one turn (text calls)
 *   sum.timing(data)                          a call.timing event from the voice session (preferred)
 *   sum.set({ kind, ringReasons, service, screenBackup, handover, browserSpeech })
 *   await sum.finish({ outcome })             publishes `call.summary` once; later calls return the same summary
 *
 * Caller lines not in English get an English line under them: Claude's when it read
 * the turn, else `translate(lines)` at the end (with a time limit), else a short
 * gloss of what the rules understood.
 */

const events = require('./events');

const STAGES = new Set(['service', 'safety', 'details', 'pick', 'yes_no', 'status', 'cancel', 'other']);

const percentile = (sorted, p) => (sorted.length ? sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] : null);

function createCallSummary({ callId, jobId, lang = 'en', kind = 'booking', service = null, clock = { now: () => Date.now() }, publish = null, translate = null, translateMs = 4000 } = {}) {
  const startedAt = clock.now();
  const s = {
    callId,
    jobId,
    service,
    lang,
    kind,
    ringReasons: null,
    turns: { caller: 0, rules: 0, claude: 0, unclear: 0 },
    fallbackReplies: 0,
    sayAgain: 0,
    silences: 0,
    screenBackup: null,
    claudeTimeouts: 0,
    sttFailures: 0,
    browserSpeech: false,
    reconnects: 0,
    handover: null,
    missed: [],
    transcript: [],
  };
  const sessionMs = [];
  const ownMs = [];
  let done = null;

  const at = () => new Date(clock.now()).toISOString();

  return {
    get data() {
      return s;
    },
    agent(text, en) {
      s.transcript.push({ who: 'agent', text, ...(lang !== 'en' ? { en: en || null } : {}), lane: null, at: at() });
    },
    caller(text, { lane = null, en = null, stage = 'other', gloss = null } = {}) {
      s.turns.caller += 1;
      if (lane === 'rules') s.turns.rules += 1;
      else if (lane === 'claude') s.turns.claude += 1;
      else s.turns.unclear += 1;
      s.transcript.push({ who: 'caller', text, ...(lang !== 'en' ? { en, gloss } : {}), lane: lane || null, at: at() });
      if (!lane) s.missed.push({ text, lang, stage: STAGES.has(stage) ? stage : 'other', at: at() });
    },
    screen(text) {
      s.transcript.push({ who: 'screen', text, en: null, lane: null, at: at() });
    },
    count(name, n = 1) {
      if (typeof s[name] === 'number') s[name] += n;
    },
    set(fields) {
      for (const [k, v] of Object.entries(fields || {})) {
        if (k === 'screenBackup' && s.screenBackup) continue; // the first reason is the one that counts
        if (v !== undefined) s[k] = v;
      }
    },
    firstWord(ms) {
      if (Number.isFinite(ms) && ms >= 0) ownMs.push(Math.round(ms));
    },
    timing(data) {
      const sp = data && data.spans;
      if (!sp) return;
      const ms = Number.isFinite(sp.totalMs) ? sp.totalMs : sp.firstAudioMs;
      if (Number.isFinite(ms)) sessionMs.push(Math.round(ms));
    },
    /** Publish once. A dropped call is finished from end() like any other. */
    async finish({ outcome }) {
      if (done) return done;
      const endedAt = clock.now();
      const list = (sessionMs.length ? sessionMs : ownMs).slice().sort((a, b) => a - b);
      const summary = {
        ...s,
        startedAt: new Date(startedAt).toISOString(),
        endedAt: new Date(endedAt).toISOString(),
        seconds: Math.max(0, Math.round((endedAt - startedAt) / 1000)),
        outcome,
        firstWordMs: { median: percentile(list, 50), p95: percentile(list, 95) },
      };
      done = summary;
      if (lang !== 'en') await fillEnglish(summary, translate, translateMs);
      try {
        (publish || events.publish)({ type: 'call.summary', jobId, data: summary });
      } catch (err) {
        console.warn(`[call-summary] could not publish ${callId}: ${err.message}`);
      }
      return summary;
    },
  };
}

/** English under every caller line: a translation when one can be had in time, else a gloss. */
async function fillEnglish(summary, translate, ms) {
  const need = summary.transcript.filter((t) => t.who === 'caller' && !t.en);
  if (!need.length) {
    for (const t of summary.transcript) delete t.gloss;
    return;
  }
  if (typeof translate === 'function') {
    let timer = null;
    try {
      const out = await Promise.race([
        Promise.resolve(translate(need.map((t) => t.text))).catch(() => null),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), ms);
        }),
      ]);
      if (Array.isArray(out)) need.forEach((t, i) => typeof out[i] === 'string' && out[i] && (t.en = out[i]));
    } finally {
      clearTimeout(timer);
    }
  }
  for (const t of need) if (!t.en) t.en = t.gloss || (t.lane ? '(understood, no translation)' : '(not understood)');
  for (const t of summary.transcript) delete t.gloss;
}

module.exports = { createCallSummary };
