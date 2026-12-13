'use strict';

/**
 * Voice learning (contracts/ondemand.md section 10, interface in section 11). W6 owns this file.
 *
 * Every on-demand call ends with one call.summary event (W3). This module reads
 * them, with the call.lesson events, from the saved event list (od_events), and
 * works out:
 *
 *   summaries({range})      the calls, newest first
 *   points(summary)         { points, reasons, breakdown }: the section 10 table
 *   worst({range, limit})   the calls that went worst: most points first, newest first when tied
 *   missed({range})         the words the agent missed, by stage and language
 *   numbers({range})        the voice numbers, overall and per language
 *   exportArchive({format}) the archive as one file: 'md' (a string) or 'json'
 *   overview({range})       the Voice AI page's numbers: booking rate, cost, delay, by service,
 *                           language and prompt version, what to fix next, the latest replay
 *
 * Also here, for the desk routes: list() (the calls table), call(callId),
 * lessons(), addLesson() and markFixed() (each saved as a call.lesson event),
 * and deskJobs() (the jobs for the desk, real or fixtures).
 *
 * With dev tools on (CARFIX_OD_DEV_TOOLS) and no real summary yet, the sample
 * calls in contracts/fixtures/ondemand/call-summaries.json stand in, marked
 * sample: true, so the page has something to show. Samples ignore the range
 * (their dates are fixed).
 *
 * range: 'today' (since midnight in Bengaluru), 'week' (today and the 6 days
 * before) or 'all'.
 */

const crypto = require('node:crypto');
const config = require('../config');
const events = require('./events');
const store = require('./store');
const fixtures = require('./fixtures');
const SAMPLES = require('../../contracts/fixtures/ondemand/call-summaries.json');

const LANGS = ['en', 'hi', 'kn', 'ta', 'te'];
const LANG_NAME = { en: 'English', hi: 'Hindi', kn: 'Kannada', ta: 'Tamil', te: 'Telugu' };
const KINDS = ['booking', 'status', 'ring'];
const TAGS = ['rules_words', 'prompt', 'speech_to_text', 'speed', 'flow', 'other'];
const RANGES = ['today', 'week', 'all'];
const RING_STATES = ['ringing', 'answered', 'declined', 'missed', 'spoken_in_call'];
const STAGES = ['service', 'safety', 'details', 'pick', 'yes_no', 'status', 'cancel', 'other'];

const DAY = 86_400_000;
const IST = 330 * 60_000; // Bengaluru, UTC+5:30, no daylight saving

/* ---------- reading the saved events ---------- */

/**
 * call.summary and call.lesson, oldest first. A direct query on the same table
 * events.history() reads, filtered by type in SQL: history() reads its row
 * limit before filtering, so a busy day of job.updated events would push the
 * summaries out. Falls back to history() if the table can't be read directly.
 */
function learningEvents() {
  try {
    return store
      .db()
      .prepare("SELECT data FROM od_events WHERE type IN ('call.summary', 'call.lesson') ORDER BY id")
      .all()
      .map((r) => JSON.parse(r.data));
  } catch {
    return events.history({ types: ['call.summary', 'call.lesson'], limit: 100_000 });
  }
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** A summary with every field the numbers read, whatever the agent sent. */
function normalize(s, extra = {}) {
  const turns = s.turns || {};
  return {
    ...s,
    callId: String(s.callId),
    jobId: s.jobId || null,
    service: s.service || null,
    lang: LANGS.includes(s.lang) ? s.lang : 'en',
    kind: KINDS.includes(s.kind) ? s.kind : 'booking',
    outcome: s.outcome || null,
    seconds: num(s.seconds),
    turns: { caller: num(turns.caller), rules: num(turns.rules), claude: num(turns.claude), unclear: num(turns.unclear) },
    fallbackReplies: num(s.fallbackReplies),
    sayAgain: num(s.sayAgain),
    silences: num(s.silences),
    screenBackup: s.screenBackup || null,
    claudeTimeouts: num(s.claudeTimeouts),
    sttFailures: num(s.sttFailures),
    browserSpeech: Boolean(s.browserSpeech),
    reconnects: num(s.reconnects),
    firstWordMs: { median: num(s.firstWordMs && s.firstWordMs.median), p95: num(s.firstWordMs && s.firstWordMs.p95) },
    handover: s.handover || (s.outcome === 'handover' ? { reason: 'other' } : null),
    missed: Array.isArray(s.missed) ? s.missed : [],
    transcript: Array.isArray(s.transcript) ? s.transcript : [],
    // The Voice AI fields (call-summary.js). Older summaries have none: booked from the outcome,
    // no cost, and the delay from the first-word numbers.
    promptVersion: s.promptVersion || null,
    booked: typeof s.booked === 'boolean' ? s.booked : s.outcome === 'paid',
    usage: normUsage(s.usage),
    cost: normCost(s.cost),
    delays: normDelays(s.delays, s.firstWordMs),
    ...extra,
  };
}

function normUsage(u) {
  const c = (u && u.claude) || {};
  return {
    claude: { model: c.model || null, calls: num(c.calls), input: num(c.input), cacheRead: num(c.cacheRead), cacheWrite: num(c.cacheWrite), output: num(c.output) },
    listenSec: num(u && u.listenSec),
    spoken: u && u.spoken && typeof u.spoken === 'object' ? u.spoken : {},
  };
}
function normCost(c) {
  const p = (c && c.claudeParts) || {};
  return {
    claude: num(c && c.claude),
    claudeParts: { input: num(p.input), cacheRead: num(p.cacheRead), cacheWrite: num(p.cacheWrite), output: num(p.output) },
    listening: num(c && c.listening),
    speaking: num(c && c.speaking),
    total: num(c && c.total),
  };
}
function normDelays(d, fw) {
  const turns = d && Array.isArray(d.turns) ? d.turns : [];
  const ms = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
  return {
    turns,
    medianMs: d ? ms(d.medianMs) : ms(fw && fw.median),
    p90Ms: d ? ms(d.p90Ms) : ms(fw && fw.p95),
  };
}

const timeOf = (s) => Date.parse(s.startedAt || s.endedAt || s.savedAt || 0) || 0;
const newestFirst = (a, b) => timeOf(b) - timeOf(a);

/** The start of the range, in ms (0 for 'all'). */
function since(range, now = Date.now()) {
  if (range === 'all') return 0;
  const midnight = Math.floor((now + IST) / DAY) * DAY - IST;
  return range === 'today' ? midnight : midnight - 6 * DAY;
}

/** Everything learning needs, read once: { summaries, lessons, sample }. */
function read() {
  const list = learningEvents();
  const byId = new Map();
  const lessonEvents = [];
  for (const e of list) {
    if (e.type === 'call.summary') {
      const s = (e.data && e.data.summary) || e.data;
      if (s && s.callId) byId.set(String(s.callId), normalize(s, { savedAt: e.at }));
    } else if (e.type === 'call.lesson') lessonEvents.push(e);
  }
  const sample = byId.size === 0 && config.odDevTools;
  const summaries = sample ? SAMPLES.summaries.map((s) => normalize(s, { sample: true })) : [...byId.values()];
  const lessons = new Map();
  if (sample) for (const l of SAMPLES.lessons) lessons.set(l.id, { ...l, sample: true });
  for (const e of lessonEvents) {
    const l = e.data && e.data.lesson;
    if (l && l.id) lessons.set(l.id, { ...(lessons.get(l.id) || {}), ...l });
  }
  return { summaries: summaries.sort(newestFirst), lessons: [...lessons.values()], lessonEvents, sample };
}

function inRange(list, range = 'week', now = Date.now()) {
  const from = since(range, now);
  return list.filter((s) => s.sample || timeOf(s) >= from);
}

/** The calls in the range, newest first. */
function summaries({ range = 'week', now } = {}) {
  return inRange(read().summaries, range, now);
}

/* ---------- points: which calls went worst ---------- */

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const words = (id) => String(id || '').replace(/_/g, ' ');

/**
 * Points per call, exactly the table in contract section 10. reasons are the
 * labels of every row that scored; breakdown has the points of each.
 */
function points(summary) {
  const s = normalize(summary || { callId: '?' });
  const rows = [];
  const add = (id, label, pts) => pts > 0 && rows.push({ id, label, points: pts });
  if (s.kind === 'booking' && (s.outcome === 'dropped' || s.outcome === 'hung_up')) {
    add('dropped', s.outcome === 'dropped' ? 'Booking call dropped before paying' : 'Caller hung up before paying', 3);
  }
  if (s.handover && s.handover.reason !== 'safety') add('handover', `Handed to a person (${words(s.handover.reason || 'other')})`, 2);
  if (s.screenBackup) add('screen', `Options sent to the screen (${words(s.screenBackup)})`, 2);
  add('unclear', plural(s.turns.unclear, 'unclear turn'), s.turns.unclear);
  add('claude_timeouts', plural(s.claudeTimeouts, 'Claude timeout'), s.claudeTimeouts);
  if (s.sttFailures > 0 || s.browserSpeech) {
    const what = [s.sttFailures > 0 ? 'Speech-to-text failed' : null, s.browserSpeech ? 'browser speech recognition used' : null].filter(Boolean).join(', ');
    add('speech', what.charAt(0).toUpperCase() + what.slice(1), 1);
  }
  if (s.firstWordMs.p95 > 2500) add('slow', `First words slow (p95 ${(s.firstWordMs.p95 / 1000).toFixed(1)} s)`, 1);
  if (s.kind === 'booking' && s.seconds > 240) add('long', 'Booking call over 4 minutes', 1);
  const again = s.sayAgain + s.silences;
  if (again > 0) {
    const what = [s.sayAgain ? plural(s.sayAgain, '“say that again”', '“say that again”s') : null, s.silences ? plural(s.silences, 'silence') : null].filter(Boolean).join(', ');
    add('again', what, 0.5 * again);
  }
  return { points: rows.reduce((a, r) => a + r.points, 0), reasons: rows.map((r) => r.label), breakdown: rows };
}

const scored = (s) => ({ ...s, ...points(s) });
const worstFirst = (a, b) => b.points - a.points || newestFirst(a, b);

/** The calls that went worst: the top `limit` by points, newest first when tied. Calls with no points aren't listed. */
function worst({ range = 'week', limit = 10, now } = {}) {
  return summaries({ range, now }).map(scored).filter((s) => s.points > 0).sort(worstFirst).slice(0, limit);
}

/** The calls table: no transcript, with points, reasons and lesson counts. */
function list({ sort = 'worst', range = 'week', lang = '', outcome = '', limit = 100, now } = {}) {
  const { summaries: all, lessons, sample } = read();
  const open = (id) => lessons.filter((l) => l.callId === id && !l.fixed).length;
  const calls = inRange(all, range, now)
    .filter((s) => (!lang || s.lang === lang) && (!outcome || s.outcome === outcome))
    .map(scored)
    .sort(sort === 'newest' ? newestFirst : worstFirst)
    .slice(0, limit)
    .map(({ transcript, delays, ...s }) => ({
      ...s,
      costTotal: s.cost.total,
      medianMs: delays.medianMs,
      p90Ms: delays.p90Ms,
      lines: transcript.length,
      openLessons: open(s.callId),
      lessons: lessons.filter((l) => l.callId === s.callId).length,
    }));
  return { calls, sample };
}

/** One call with its transcript, points and lessons, or null. */
function call(callId) {
  const { summaries: all, lessons } = read();
  const s = all.find((x) => x.callId === String(callId));
  if (!s) return null;
  return { call: scored(s), lessons: lessons.filter((l) => l.callId === s.callId).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)) };
}

/* ---------- missed words ---------- */

/** Grouped by stage and language, most first, each with a count and up to 3 examples (newest first). */
function missed({ range = 'week', now } = {}) {
  const groups = new Map();
  for (const s of summaries({ range, now })) {
    for (const m of s.missed) {
      const lang = LANGS.includes(m.lang) ? m.lang : s.lang;
      const stage = STAGES.includes(m.stage) ? m.stage : 'other';
      const key = `${stage}|${lang}`;
      if (!groups.has(key)) groups.set(key, { stage, lang, count: 0, examples: [], lastAt: null });
      const g = groups.get(key);
      g.count += 1;
      const at = m.at || s.startedAt || null;
      if (!g.lastAt || Date.parse(at) > Date.parse(g.lastAt)) g.lastAt = at;
      const text = String(m.text || '').trim();
      // English for the example: the caller's line in the transcript with the same words.
      const line = s.transcript.find((l) => l.who === 'caller' && String(l.text || '').trim() === text);
      const seen = g.examples.find((x) => x.text === text);
      if (seen && Date.parse(at) > Date.parse(seen.at)) Object.assign(seen, { at, callId: s.callId, en: seen.en || (line && line.en) || null });
      else if (text && !seen) g.examples.push({ text, en: (line && line.en) || null, callId: s.callId, at });
    }
  }
  return [...groups.values()]
    .map((g) => ({ ...g, examples: g.examples.sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0)).slice(0, 3) }))
    .sort((a, b) => b.count - a.count || Date.parse(b.lastAt || 0) - Date.parse(a.lastAt || 0));
}

/* ---------- the voice numbers ---------- */

const round2 = (n) => Math.round(n * 100) / 100;
const share = (a, b) => (b ? round2(a / b) : null);
function percentile(values, p) {
  const v = values.filter((x) => x > 0).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.ceil((p / 100) * v.length) - 1)];
}
const tally = (list, keyOf) => list.reduce((acc, x) => {
  const k = keyOf(x);
  if (k) acc[k] = (acc[k] || 0) + 1;
  return acc;
}, {});

/** How a pick was made: a 'screen' line in the transcript is a tap. */
function pickVia(s) {
  if (s.pickVia === 'voice' || s.pickVia === 'screen') return s.pickVia;
  if (!['paid', 'picked_not_paid'].includes(s.outcome) || s.kind !== 'booking') return null;
  return s.transcript.some((l) => l.who === 'screen' && /^tapped/i.test(String(l.text || ''))) ? 'screen' : 'voice';
}

/** The section 10 numbers for one set of calls. */
function count(list) {
  const n = list.length;
  const sum = (f) => list.reduce((a, s) => a + f(s), 0);
  const paidJobs = new Map();
  for (const s of list) {
    if (s.outcome === 'paid') paidJobs.set(s.jobId || s.callId, true);
  }
  for (const s of list) if (s.handover && paidJobs.has(s.jobId || s.callId)) paidJobs.set(s.jobId || s.callId, false);
  const picks = tally(list, pickVia);
  const turns = { caller: sum((s) => s.turns.caller), rules: sum((s) => s.turns.rules), claude: sum((s) => s.turns.claude), unclear: sum((s) => s.turns.unclear) };
  return {
    calls: n,
    byKind: Object.fromEntries(KINDS.map((k) => [k, list.filter((s) => s.kind === k).length])),
    outcomes: tally(list, (s) => s.outcome),
    paidJobs: paidJobs.size,
    paidNoPerson: [...paidJobs.values()].filter(Boolean).length,
    paidNoPersonShare: share([...paidJobs.values()].filter(Boolean).length, paidJobs.size),
    picks: { voice: picks.voice || 0, screen: picks.screen || 0 },
    screenBackups: tally(list, (s) => s.screenBackup),
    perCall: { unclear: n ? round2(turns.unclear / n) : null, sayAgain: n ? round2(sum((s) => s.sayAgain) / n) : null, silences: n ? round2(sum((s) => s.silences) / n) : null },
    turns,
    understood: { rules: share(turns.rules, turns.caller), claude: share(turns.claude, turns.caller), unclear: share(turns.unclear, turns.caller) },
    claudeTimeouts: sum((s) => s.claudeTimeouts),
    fallbackReplies: sum((s) => s.fallbackReplies),
    sttFailures: sum((s) => s.sttFailures),
    browserSpeechCalls: list.filter((s) => s.browserSpeech).length,
    browserSpeechShare: share(list.filter((s) => s.browserSpeech).length, n),
    // Per call we only have the median and p95, so: the median of the medians, the p95 of the p95s.
    firstWordMs: { median: percentile(list.map((s) => s.firstWordMs.median), 50), p95: percentile(list.map((s) => s.firstWordMs.p95), 95) },
    handovers: tally(list, (s) => s.handover && (s.handover.reason || 'other')),
    dropped: list.filter((s) => s.outcome === 'dropped').length,
    hungUp: list.filter((s) => s.outcome === 'hung_up').length,
  };
}

/** Rings on the jobs, by how they ended (from job.rings: a ring has no summary unless answered). */
function ringCounts(jobs, from, sample) {
  const out = Object.fromEntries(RING_STATES.map((s) => [s, 0]));
  for (const j of jobs) for (const r of j.rings || []) if (RING_STATES.includes(r.state) && (sample || Date.parse(r.at) >= from)) out[r.state] += 1;
  return out;
}

/** The voice numbers (contract section 10), overall and per language. jobs: for the rings (default: deskJobs()). */
function numbers({ range = 'week', now = Date.now(), jobs = null } = {}) {
  const { summaries: all, sample } = read();
  const list = inRange(all, range, now);
  const desk = jobs ? { jobs, source: 'given' } : deskJobs();
  return {
    range,
    from: range === 'all' ? null : new Date(since(range, now)).toISOString(),
    sample,
    overall: { ...count(list), rings: ringCounts(desk.jobs, since(range, now), desk.source === 'fixtures') },
    byLang: Object.fromEntries(LANGS.map((l) => [l, count(list.filter((s) => s.lang === l))])),
  };
}

/* ---------- lessons ---------- */

/** Every lesson, newest first. state: 'open' | 'fixed' | '' (all). */
function lessons({ state = '' } = {}) {
  const { lessons: all, summaries: calls } = read();
  const byCall = new Map(calls.map((s) => [s.callId, s]));
  return all
    .filter((l) => !state || (state === 'fixed' ? l.fixed : !l.fixed))
    .map((l) => {
      const s = byCall.get(l.callId);
      return { ...l, call: s ? { lang: s.lang, kind: s.kind, service: s.service, outcome: s.outcome, startedAt: s.startedAt } : null };
    })
    .sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0));
}

const invalid = (fields, message) => ({ ok: false, error: 'invalid', fields, message });
const cleanOpId = (opId) => (typeof opId === 'string' && opId.trim() && opId.length <= 100 ? opId.trim() : null);

/** The result of an earlier command with this opId, if any (a repeated opId changes nothing). */
function replayed(lessonEvents, opId, action) {
  const e = lessonEvents.find((x) => x.data && x.data.opId === opId && x.data.action === action);
  return e ? { ok: true, lesson: e.data.lesson, replayed: true } : null;
}

/** Write a lesson for a call: one call.lesson event. */
function addLesson({ opId, callId, text, tag = 'other', by = 'Desk' } = {}) {
  const op = cleanOpId(opId);
  if (!op) return invalid(['opId'], 'Every change needs an opId.');
  const { summaries: all, lessonEvents } = read();
  const again = replayed(lessonEvents, op, 'written');
  if (again) return again;
  const clean = String(text || '').trim().replace(/\s+/g, ' ');
  const fields = [];
  if (!clean || clean.length > 1000) fields.push('text');
  if (!TAGS.includes(tag || 'other')) fields.push('tag');
  if (fields.length) return invalid(fields, `A lesson needs text (up to 1,000 characters) and a tag: ${TAGS.join(', ')}.`);
  const s = all.find((x) => x.callId === String(callId));
  if (!s) return { ok: false, error: 'not_found', what: 'call' };
  const lesson = { id: `ls-${crypto.randomUUID().slice(0, 8)}`, callId: s.callId, text: clean, tag: tag || 'other', by: String(by || 'Desk').slice(0, 80), at: new Date().toISOString(), fixed: false };
  events.publish({ type: 'call.lesson', jobId: s.jobId, data: { opId: op, action: 'written', lesson } });
  return { ok: true, lesson };
}

/** Mark a lesson fixed: another call.lesson event with the whole lesson. Already fixed: nothing changes. */
function markFixed({ opId, lessonId, by = 'Desk' } = {}) {
  const op = cleanOpId(opId);
  if (!op) return invalid(['opId'], 'Every change needs an opId.');
  const { lessons: all, summaries: calls, lessonEvents } = read();
  const again = replayed(lessonEvents, op, 'fixed');
  if (again) return again;
  const l = all.find((x) => x.id === String(lessonId));
  if (!l) return { ok: false, error: 'not_found', what: 'lesson' };
  if (l.fixed) return { ok: true, lesson: l };
  const lesson = { ...l, fixed: true, fixedBy: String(by || 'Desk').slice(0, 80), fixedAt: new Date().toISOString() };
  delete lesson.sample;
  const s = calls.find((x) => x.callId === l.callId);
  events.publish({ type: 'call.lesson', jobId: (s && s.jobId) || null, data: { opId: op, action: 'fixed', lesson } });
  return { ok: true, lesson };
}

/* ---------- the jobs the desk sees ---------- */

/**
 * The on-demand jobs, newest first: the real ones from jobs.js (W1) once it
 * exists, otherwise the fixtures. Loaded lazily, so this works before W1 merges.
 */
function deskJobs({ state = '' } = {}) {
  let jobs = null;
  try {
    jobs = require('./jobs');
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND' || !String(err.message).includes('./jobs')) throw err;
  }
  if (jobs && typeof jobs.list === 'function') {
    return { jobs: jobs.list(state ? { state } : {}) || [], source: 'jobs' };
  }
  const list = fixtures
    .all()
    .filter((j) => !state || j.state === state)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return { jobs: list, source: 'fixtures' };
}

/* ---------- the archive as one file ---------- */

const istTime = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '');
const istDate = (ms) => new Date(ms + IST).toISOString().slice(0, 10);
const mins = (sec) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;
const pct = (x) => (x == null ? '–' : `${Math.round(x * 100)}%`);
const cell = (t) => String(t == null ? '' : t).replace(/\|/g, '\\|').replace(/\s+/g, ' ');
const LANE = { rules: 'rules', claude: 'Claude' };

/**
 * The archive: the worst calls (with transcripts and their lessons), every
 * lesson, the missed words and the numbers. format 'md' -> body is Markdown,
 * 'json' -> body is an object. Save the md to docs/ondemand/learning/<date>.md.
 */
function exportArchive({ format = 'md', range = 'all', limit = 10, now = Date.now() } = {}) {
  const { lessons: allLessons, sample } = read();
  const worstCalls = worst({ range, limit, now });
  const missedWords = missed({ range, now });
  const nums = numbers({ range, now });
  const lessonsOf = (id) => allLessons.filter((l) => l.callId === id);
  const date = istDate(now);
  const archive = {
    exportedAt: new Date(now).toISOString(),
    range,
    sample,
    worst: worstCalls.map((s) => ({ ...s, lessons: lessonsOf(s.callId) })),
    lessons: lessons(),
    missed: missedWords,
    numbers: nums,
  };
  if (format === 'json') return { format, filename: `carfix-voice-learning-${date}.json`, contentType: 'application/json', body: archive };

  const o = nums.overall;
  const out = [];
  const line = (t = '') => out.push(t);
  line(`# CarFix voice learning: ${date}`);
  line();
  line(`Exported ${istTime(archive.exportedAt)} (Bengaluru time). Range: ${range === 'all' ? 'every saved call' : range === 'today' ? 'today' : 'this week'}. ${plural(o.calls, 'call')}${sample ? ' (sample calls, not real ones)' : ''}.`);
  line();
  line('## Numbers');
  line();
  line(`- Calls: ${o.calls} (${KINDS.map((k) => `${o.byKind[k]} ${k}`).join(', ')})`);
  line(`- Paid jobs booked with no person: ${o.paidNoPerson} of ${o.paidJobs} (${pct(o.paidNoPersonShare)})`);
  line(`- Picks: ${o.picks.voice} by voice, ${o.picks.screen} on screen`);
  line(`- Caller turns: ${o.turns.caller}, understood by rules ${o.turns.rules}, by Claude ${o.turns.claude}, not understood ${o.turns.unclear}`);
  line(`- Per call: ${o.perCall.unclear ?? '–'} unclear turns, ${o.perCall.sayAgain ?? '–'} “say that again”, ${o.perCall.silences ?? '–'} silences`);
  line(`- Claude timeouts ${o.claudeTimeouts}, fallback replies ${o.fallbackReplies}, speech-to-text failures ${o.sttFailures}, calls on browser speech ${o.browserSpeechCalls} (${pct(o.browserSpeechShare)})`);
  line(`- First words: median ${o.firstWordMs.median ?? '–'} ms, p95 ${o.firstWordMs.p95 ?? '–'} ms`);
  line(`- Handovers: ${Object.entries(o.handovers).map(([k, v]) => `${words(k)} ${v}`).join(', ') || 'none'}; dropped ${o.dropped}, hung up ${o.hungUp}`);
  line(`- Rings: ${RING_STATES.map((k) => `${words(k)} ${o.rings[k]}`).join(', ')}`);
  line();
  line('| Language | Calls | Unclear / call | Screen backups | Handovers | First words p95 |');
  line('|---|---|---|---|---|---|');
  for (const l of LANGS) {
    const n = nums.byLang[l];
    if (!n.calls) continue;
    line(`| ${LANG_NAME[l]} | ${n.calls} | ${n.perCall.unclear} | ${Object.values(n.screenBackups).reduce((a, v) => a + v, 0)} | ${Object.values(n.handovers).reduce((a, v) => a + v, 0)} | ${n.firstWordMs.p95 ?? '–'} ms |`);
  }
  line();
  line('## Worst calls');
  line();
  if (!archive.worst.length) line('No call scored any points.');
  archive.worst.forEach((s, i) => {
    line(`### ${i + 1}. ${s.callId}: ${s.points} ${s.points === 1 ? 'point' : 'points'}`);
    line();
    line(`${LANG_NAME[s.lang]} · ${s.kind}${s.ringReasons && s.ringReasons.length ? ` (${s.ringReasons.map(words).join(', ')})` : ''} · ${s.service || 'no service'} · ${words(s.outcome || 'unknown')} · ${istTime(s.startedAt)} · ${mins(s.seconds)}${s.jobId ? ` · job ${s.jobId}` : ''}`);
    line();
    line(`Why: ${s.reasons.join('; ')}.`);
    line();
    line('Transcript:');
    line();
    for (const t of s.transcript) {
      const who = t.who === 'caller' ? `Caller (${t.lane ? LANE[t.lane] || t.lane : 'not understood'})` : t.who === 'screen' ? 'Screen' : 'Agent';
      line(`- **${who}:** ${cell(t.text)}`);
      if (t.en) line(`  _${cell(t.en)}_`);
    }
    if (s.missed.length) {
      line();
      line(`Missed: ${s.missed.map((m) => `“${cell(m.text)}” (${m.stage || 'other'})`).join(', ')}`);
    }
    line();
    const ls = s.lessons;
    if (ls.length) {
      line('Lessons:');
      line();
      for (const l of ls) line(`- [${l.fixed ? 'fixed' : 'open'}] ${l.tag}: ${cell(l.text)} (${l.by || 'Desk'}, ${istTime(l.at)})`);
    } else line('No lesson yet.');
    line();
  });
  line('## Lessons');
  line();
  for (const [title, list] of [['Open', archive.lessons.filter((l) => !l.fixed)], ['Fixed', archive.lessons.filter((l) => l.fixed)]]) {
    line(`### ${title} (${list.length})`);
    line();
    if (!list.length) line('None.');
    for (const l of list) line(`- ${l.tag}: ${cell(l.text)} (call ${l.callId}, ${l.by || 'Desk'}, ${istTime(l.at)}${l.fixed && l.fixedAt ? `, fixed ${istTime(l.fixedAt)}` : ''})`);
    line();
  }
  line('## Missed words');
  line();
  line('The words neither the rules nor Claude understood: the list to add to the rules.');
  line();
  if (!missedWords.length) line('None.');
  else {
    line('| Stage | Language | Count | Examples |');
    line('|---|---|---|---|');
    for (const g of missedWords) line(`| ${g.stage} | ${LANG_NAME[g.lang]} | ${g.count} | ${g.examples.map((x) => `“${cell(x.text)}”${x.en ? ` (${cell(x.en)})` : ''}`).join('; ')} |`);
  }
  line();
  return { format: 'md', filename: `carfix-voice-learning-${date}.md`, contentType: 'text/markdown', body: out.join('\n') };
}

/* ---------- the Voice AI overview ---------- */

const r4 = (n) => Math.round(n * 1e4) / 1e4;
const perOf = (total, n) => (n ? r4(total / n) : null);

// What to fix next: one plain label per points row (learning.points breakdown ids).
const FIX_LABEL = {
  dropped: 'Callers hung up or dropped before paying',
  handover: 'Handed to a person (not for safety)',
  screen: 'Options had to go on the screen',
  unclear: 'Caller turns nobody understood',
  claude_timeouts: 'Claude too slow to answer',
  speech: 'Speech-to-text failed or the browser had to listen',
  slow: 'Slow first words (p95 over 2.5 s)',
  long: 'Booking calls over 4 minutes',
  again: '“Say that again” and silences',
};

/** Each call's waits (totalMs per turn), or its median when it has no turns. */
function waitsOf(s) {
  const t = s.delays.turns.map((d) => Number(d && d.totalMs)).filter((v) => Number.isFinite(v) && v > 0);
  return t.length ? t : s.delays.medianMs ? [s.delays.medianMs] : [];
}

/** Booking rate, cost and delay for one group of calls. bookingRate is over booking calls only. */
function group(list) {
  const calls = list.length;
  const booked = list.filter((s) => s.booked).length;
  const bookingCalls = list.filter((s) => s.kind === 'booking').length;
  const costTotal = r4(list.reduce((a, s) => a + s.cost.total, 0));
  return { calls, booked, bookingCalls, bookingRate: bookingCalls ? round2(booked / bookingCalls) : null, costTotal, costPerCall: perOf(costTotal, calls), medianMs: percentile(list.flatMap(waitsOf), 50) };
}

/** The latest replay run, if the replay module is there (it's built on its own branch). May be a promise. */
function latestReplay() {
  try {
    const run = require('./replay').latestRun();
    if (run && typeof run.then === 'function') return run.then(shortRun, () => null);
    return shortRun(run);
  } catch {
    return null;
  }
}
const shortRun = (r) => (r && typeof r === 'object' ? { runId: r.runId || null, at: r.at || null, promptVersion: r.promptVersion || null, passed: num(r.passed), total: num(r.total) } : null);

/**
 * The Voice AI page's numbers for the range (GET /api/od/desk/overview). Costs in rupees,
 * rates 0..1 (null with nothing to count). `replay` may be a promise (the route awaits it).
 */
function overview({ range = 'week', now = Date.now() } = {}) {
  const { summaries: all, sample } = read();
  const list = inRange(all, range, now);
  const g = group(list);
  const waits = list.flatMap(waitsOf);
  const split = (k) => r4(list.reduce((a, s) => a + s.cost[k], 0));
  const by = (keyOf) => {
    const m = new Map();
    for (const s of list) {
      const k = keyOf(s);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(s);
    }
    return m;
  };
  const rows = (m) => [...m].map(([key, l]) => ({ key, ...group(l) })).sort((a, b) => b.calls - a.calls || String(a.key).localeCompare(String(b.key)));

  const byPrompt = [...by((s) => s.promptVersion || 'unknown')]
    .map(([version, l]) => {
      const { calls, booked, bookingCalls, bookingRate, costPerCall, medianMs } = group(l);
      const firstAt = l.map(timeOf).filter(Boolean).sort((a, b) => a - b)[0];
      return { version, firstAt: firstAt ? new Date(firstAt).toISOString() : null, calls, booked, bookingCalls, bookingRate, costPerCall, medianMs };
    })
    .sort((a, b) => Date.parse(b.firstAt || 0) - Date.parse(a.firstAt || 0));

  const fixes = new Map();
  for (const s of list.map(scored).sort(newestFirst)) {
    for (const row of s.breakdown) {
      if (!fixes.has(row.id)) fixes.set(row.id, { key: row.id, reason: FIX_LABEL[row.id] || row.label, calls: 0, costTotal: 0, exampleCallId: s.callId });
      const f = fixes.get(row.id);
      f.calls += 1;
      f.costTotal += s.cost.total;
    }
  }
  const fixNext = [...fixes.values()]
    .map((f) => ({ ...f, costTotal: r4(f.costTotal) }))
    .sort((a, b) => b.calls - a.calls || b.costTotal - a.costTotal)
    .slice(0, 3);

  return {
    range,
    sample,
    calls: g.calls,
    booked: g.booked,
    bookingCalls: g.bookingCalls,
    bookingRate: g.bookingRate,
    costTotal: g.costTotal,
    costPerCall: g.costPerCall,
    costPerBooking: perOf(g.costTotal, g.booked),
    costSplit: { claude: split('claude'), listening: split('listening'), speaking: split('speaking') },
    delay: { medianMs: percentile(waits, 50), p90Ms: percentile(waits, 90) },
    handoverRate: share(list.filter((s) => s.handover).length, g.calls),
    fallbackRate: share(list.filter((s) => s.fallbackReplies > 0).length, g.calls),
    byService: rows(by((s) => s.service || 'unknown')).map(({ key, calls, booked, bookingCalls, bookingRate, costPerCall }) => ({ key, calls, booked, bookingCalls, bookingRate, costPerCall })),
    byLang: rows(by((s) => s.lang)).map(({ key, calls, booked, bookingCalls, bookingRate, costPerCall, medianMs }) => ({ key, calls, booked, bookingCalls, bookingRate, costPerCall, medianMs })),
    byPrompt,
    fixNext,
    replay: latestReplay(),
  };
}

module.exports = {
  overview,
  summaries,
  points,
  worst,
  missed,
  numbers,
  exportArchive,
  list,
  call,
  lessons,
  addLesson,
  markFixed,
  deskJobs,
  since,
  TAGS,
  LANGS,
  RANGES,
};
