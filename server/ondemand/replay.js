'use strict';

/**
 * The replay set (contracts/ondemand.md section 12): a set of real recorded
 * calls, rerun through the CURRENT on-demand agent after every prompt change.
 *
 *   list()                       the saved calls, newest first
 *   add({opId, callIds, by})     save calls from their call summaries (samples too, with dev tools on)
 *   remove(callId)               take one out
 *   run({opId, by})              rerun every saved call, text only (no audio); saves and returns the run
 *   runs({limit})                the runs, newest first
 *   latestRun()                  { runId, at, promptVersion, passed, total } or null
 *
 * Saving copies, from the call summary: the caller's lines in order (their own
 * words and language, plus screen taps like "Tapped: Exide ..."), how the call
 * started (the job's service, car, place and the facts already known before the
 * call, the language, the kind of call), and what happened (booked, service,
 * option picked, outcome).
 *
 * Running never touches a real job, partner or the learning archive: each call
 * runs against its own in-memory job (a sandbox backend with the real prices
 * from quote.js), the agent's job listener is kept off the shared event bus,
 * and its call summary is caught instead of published (so learning never sees a
 * replay). Claude reads the turns the rules miss when ANTHROPIC_API_KEY is set
 * (that's the point: prompt changes); otherwise rules only. Each run says which.
 *
 * Booked in a replay: the original caller paid on the screen, so when the agent
 * gets the call to the Pay step with an option chosen, the replay pays for them.
 */

const crypto = require('node:crypto');
const config = require('../config');
const store = require('./store');
const events = require('./events');
const learning = require('./learning');
const fixtures = require('./fixtures');
const P = require('./agent-phrases');
const SAMPLES = require('../../contracts/fixtures/ondemand/call-summaries.json');

const MAX_SET = 50;
const MAX_RUNS_KEPT = 50;

/* ---------- storage ---------- */

const ready = new WeakSet();
function db() {
  const conn = store.db();
  if (!ready.has(conn)) {
    conn.exec(`CREATE TABLE IF NOT EXISTS od_replay_set (call_id TEXT PRIMARY KEY, saved_at INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS od_replay_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL UNIQUE, op_id TEXT, at INTEGER NOT NULL, data TEXT NOT NULL);`);
    ready.add(conn);
  }
  return conn;
}

const clone = (x) => JSON.parse(JSON.stringify(x));
const cleanOpId = (opId) => (typeof opId === 'string' && opId.trim() && opId.length <= 100 ? opId.trim() : null);
const invalid = (fields, message) => ({ ok: false, error: 'invalid', fields, message });

/** The saved calls, newest first. */
function list() {
  return db()
    .prepare('SELECT data FROM od_replay_set ORDER BY saved_at DESC, call_id')
    .all()
    .map((r) => JSON.parse(r.data));
}

/* ---------- the prompt version ---------- */

/** prompts.PROMPT_VERSION when agent-prompts has it, else an 8-character sha1 of the prompt and model. */
function promptVersion() {
  const prompts = require('./agent-prompts');
  if (prompts.PROMPT_VERSION) return String(prompts.PROMPT_VERSION);
  const model = process.env.CARFIX_OD_MODEL || prompts.DEFAULT_MODEL || '';
  return crypto.createHash('sha1').update(`${prompts.SYSTEM_PROMPT || ''}\n${model}`).digest('hex').slice(0, 8);
}

/* ---------- saving: a call summary -> a replay case ---------- */

const QUESTIONS = { service: 'askService', car: 'askCar', safety: 'askSafety', jobId: 'askBreakdown', towTo: 'askTowTo', when: 'askWhen', fuel: 'askFuel', symptoms: 'askSymptoms' };
const carWord = (car) => {
  if (!car || !car.name) return null;
  const parts = String(car.name).split(' ');
  return parts.length > 1 ? parts.slice(1).join(' ') : car.name;
};

/** Was this question asked in the call? (then the caller gave the fact in the call, so the replay must not know it yet) */
function asked(agentText, lang, key, car) {
  const texts = new Set();
  for (const l of [lang, 'en']) {
    try {
      texts.add(P.line(l, key, { car: carWord(car) }).text);
      texts.add(P.line(l, key, {}).text);
    } catch {
      /* no such line in that language */
    }
  }
  return [...texts].some((t) => t && agentText.includes(t));
}

/** The job the summary is about: the real one (jobs.js), else a fixture, else null. */
function jobFor(jobId) {
  if (!jobId) return null;
  try {
    const jobs = require('./jobs');
    const j = jobs.get(jobId);
    if (j) return clone(j.job && j.job.id ? j.job : j);
  } catch {
    /* jobs.js not there */
  }
  const fx = fixtures.byId(jobId);
  return fx ? clone(fx) : null;
}

/** How the call started: for a booking, a draft with only the facts known before the call. */
function startOf(s, job) {
  const base = job || clone(fixtures.get('draft'));
  if (s.kind !== 'booking') {
    // Status and ring calls open with the job as it is (the closest we have to how it was).
    // Status and ring calls open with the job as it was then: its timeline cut at the
    // ring this call answered (or the call's start), so later changes aren't known yet.
    const j = clone(base);
    delete j.id;
    const ring = (j.rings || []).find((r) => r.callId === s.callId);
    const cut = Date.parse((ring && ring.at) || s.startedAt || '') || null;
    const timeline = Array.isArray(j.timeline) ? j.timeline : [];
    const upTo = cut ? timeline.filter((e) => Date.parse(e.at) <= cut) : timeline;
    if (cut && upTo.length && upTo.length < timeline.length) {
      j.timeline = upTo;
      j.state = upTo[upTo.length - 1].state;
      if (!['cancelled', 'refunded'].includes(j.state)) {
        j.cancel = null;
        if (j.payment && j.payment.status === 'refunded') j.payment = { ...j.payment, status: 'paid' };
      }
    }
    if (ring) j.rings = j.rings.filter((r) => r === ring || Date.parse(r.at) <= cut);
    return { state: j.state, job: j };
  }
  const agentText = s.transcript.filter((t) => t.who === 'agent').map((t) => t.text).join(' \n ');
  const car = base.car || {};
  const known = (fact) => !asked(agentText, s.lang, QUESTIONS[fact], car);
  const details = {};
  for (const k of ['jobId', 'towTo', 'when', 'symptoms']) if (base.details && base.details[k] != null && known(k)) details[k] = base.details[k];
  const startCar = known('car') ? { ...car } : {};
  if (startCar.fuel && !known('fuel')) delete startCar.fuel;
  const service = known('service') ? s.service || null : null;
  const safety = service === 'breakdown' && base.safety && base.safety.asked && known('safety') ? { ...base.safety } : { asked: false, safe: null };
  return { state: 'draft', service, car: startCar, location: base.location || clone(fixtures.get('draft').location), details, safety, customer: base.customer || null };
}

const optionWord = (title) => String(title || '').trim().split(/[\s,]+/)[0].toLowerCase();

/** The option the original caller picked: from the job when it has one, else from a "Tapped: ..." line. */
function optionOf(s, job) {
  if (s.kind !== 'booking') return null;
  if (job && job.chosenOptionId && Array.isArray(job.options)) {
    const i = job.options.findIndex((o) => o.id === job.chosenOptionId);
    if (i >= 0) return { index: i + 1, id: job.options[i].id, title: job.options[i].title };
  }
  const tap = [...s.transcript].reverse().find((t) => t.who === 'screen' && /^tapped:/i.test(String(t.text || '')));
  if (tap) return { index: null, id: null, title: String(tap.text).replace(/^tapped:\s*/i, '') };
  return null;
}

/** A call summary as a replay case. */
function caseOf(summary, { by, savedAt }) {
  const s = { ...summary, transcript: Array.isArray(summary.transcript) ? summary.transcript : [] };
  const job = jobFor(s.jobId);
  const lines = s.transcript
    .filter((t) => t.who === 'caller' || (t.who === 'screen' && /^tapped:/i.test(String(t.text || ''))))
    .map((t) => (t.who === 'caller' ? { who: 'caller', text: String(t.text || ''), lang: s.lang, ...(t.en ? { en: t.en } : {}) } : { who: 'screen', text: String(t.text) }));
  const booked = typeof s.booked === 'boolean' ? s.booked : s.outcome === 'paid';
  return {
    callId: String(s.callId),
    savedAt,
    by,
    lang: s.lang || 'en',
    kind: s.kind || 'booking',
    service: s.service || null,
    jobId: s.jobId || null,
    sample: Boolean(s.sample),
    promptVersion: s.promptVersion || null,
    lines,
    start: startOf(s, job),
    expect: { booked, service: s.service || null, option: optionOf(s, job), outcome: s.outcome || null },
  };
}

/** The summary for a call id: a real one from learning, or (dev tools on) a sample. */
function summaryFor(callId) {
  const found = learning.call(callId);
  if (found && found.call) return found.call;
  if (config.odDevTools) {
    const s = SAMPLES.summaries.find((x) => x.callId === callId);
    if (s) return { ...clone(s), sample: true };
  }
  return null;
}

const opResults = new Map(); // opId -> result, so a repeated command changes nothing
function remember(opId, result) {
  opResults.set(opId, result);
  if (opResults.size > 500) opResults.delete(opResults.keys().next().value);
  return result;
}

/**
 * Save calls. callIds: the calls to save; samples: true (dev tools on) saves
 * every sample call. A call already saved is saved again from its summary.
 */
function add({ opId, callIds, samples = false, by = 'Desk' } = {}) {
  const op = cleanOpId(opId);
  if (!op) return invalid(['opId'], 'Every change needs an opId.');
  if (opResults.has(`add:${op}`)) return { ...opResults.get(`add:${op}`), set: list() };
  let ids = Array.isArray(callIds) ? callIds.map((x) => String(x).slice(0, 100)).filter(Boolean) : [];
  if (!ids.length && samples && config.odDevTools) ids = SAMPLES.summaries.map((s) => s.callId);
  if (!ids.length) return invalid(['callIds'], 'Pick at least one call to save.');
  if (ids.length > MAX_SET) return invalid(['callIds'], `Up to ${MAX_SET} calls at a time.`);
  const missing = [];
  const found = [];
  for (const id of [...new Set(ids)]) {
    const s = summaryFor(id);
    if (s) found.push(s);
    else missing.push(id);
  }
  if (missing.length) return { ok: false, error: 'not_found', what: 'call', callIds: missing };
  const existing = new Set(list().map((c) => c.callId));
  const adding = found.filter((s) => !existing.has(String(s.callId))).length;
  if (existing.size + adding > MAX_SET) return invalid(['callIds'], `The replay set holds up to ${MAX_SET} calls.`);
  const now = Date.now();
  const put = db().prepare('INSERT OR REPLACE INTO od_replay_set (call_id, saved_at, data) VALUES (?, ?, ?)');
  found.forEach((s, i) => {
    const c = caseOf(s, { by: String(by || 'Desk').slice(0, 80), savedAt: new Date(now + i).toISOString() });
    put.run(c.callId, now + i, JSON.stringify(c));
  });
  remember(`add:${op}`, { ok: true });
  return { ok: true, set: list() };
}

function remove(callId) {
  const r = db().prepare('DELETE FROM od_replay_set WHERE call_id = ?').run(String(callId));
  if (!r.changes) return { ok: false, error: 'not_found', what: 'call' };
  return { ok: true, set: list() };
}

/* ---------- running: a sandbox backend, one in-memory job per call ---------- */

const iso = () => new Date().toISOString();
const SAME = Symbol('same');

function sandbox() {
  const jobs = new Map();
  const quote = require('./quote');
  const services = require('../data/services.json');

  function change(jobId, fn) {
    const job = jobs.get(jobId);
    if (!job) return { ok: false, error: 'not_found', what: 'job' };
    const out = fn(job);
    if (out && out.ok === false) return out;
    if (out !== SAME) {
      job.version += 1;
      job.updatedAt = iso();
    }
    return { ok: true, job: clone(job) };
  }
  const enter = (job, state, by = 'system') => {
    job.state = state;
    job.timeline.push({ state, at: iso(), by });
  };
  const addFlag = (job, reason) => {
    if ((job.flags || []).some((f) => f.reason === reason && !f.resolvedAt)) return false;
    job.flags.push({ reason, at: iso() });
    return true;
  };
  const stale = (job, v) => v != null && v !== job.version && { ok: false, error: 'stale_version', current: { version: job.version } };

  return {
    jobs,
    create(id, start) {
      const draft = clone(fixtures.get('draft'));
      const job = start.job
        ? { ...draft, ...clone(start.job) }
        : {
            ...draft,
            service: start.service || null,
            car: start.car || {},
            location: start.location || draft.location,
            details: start.details || {},
            safety: start.safety || { asked: false, safe: null },
            customer: start.customer || draft.customer,
          };
      Object.assign(job, { id, version: 1, callId: null, callIds: [], replay: true, createdAt: iso(), updatedAt: iso() });
      if (!start.job) Object.assign(job, { state: 'draft', options: [], chosenOptionId: null, timeline: [{ state: 'draft', at: iso(), by: 'customer' }] });
      job.flags = (job.flags || []).map((f) => (typeof f === 'string' ? { reason: f, at: iso() } : f));
      job.pick = job.pick || { onScreen: false, reason: null, shownAt: null, heardTries: 0, via: null };
      // A ring the caller answered just now opens the call, as it did then.
      const rings = job.rings || [];
      for (let i = rings.length - 1; i >= 0; i--) {
        if (rings[i].state === 'answered') {
          rings[i] = { ...rings[i], at: iso(), endedAt: iso(), callId: null };
          break;
        }
      }
      jobs.set(id, job);
      return clone(job);
    },
    /* the agent-client interface (agent-client.js) */
    async getJob(id) {
      return jobs.has(id) ? clone(jobs.get(id)) : null;
    },
    async updateJob({ jobId, expectedVersion, opId, ...facts }) {
      return change(jobId, (job) => {
        const s = stale(job, expectedVersion);
        if (s) return s;
        if (facts.service) {
          job.service = facts.service;
          if (services.services[facts.service]) job.payment = { ...job.payment, mode: services.services[facts.service].pay };
        }
        if (facts.car) job.car = facts.car.carId ? { ...facts.car } : { ...job.car, ...facts.car };
        if (facts.location) job.location = { ...job.location, ...facts.location };
        if (facts.safety) {
          job.safety = { ...job.safety, ...facts.safety };
          if (job.safety.safe === false) addFlag(job, 'safety');
        }
        if (facts.details) job.details = { ...job.details, ...facts.details };
        if (facts.pick) job.pick = { ...job.pick, ...facts.pick };
        return undefined;
      });
    },
    async quote({ jobId, expectedVersion }) {
      return change(jobId, (job) => {
        const s = stale(job, expectedVersion);
        if (s) return s;
        if (!['draft', 'quoted'].includes(job.state)) return { ok: false, error: 'not_allowed' };
        if (job.service === 'breakdown' && job.safety && job.safety.safe === false) return { ok: false, error: 'not_allowed', reason: 'safety' };
        const q = quote.options(job);
        if (!q || !q.ok) return q && q.ok === false ? q : { ok: false, error: 'invalid' };
        job.options = q.options;
        job.details = { ...job.details, ...(q.details || {}) };
        if (job.chosenOptionId && !job.options.some((o) => o.id === job.chosenOptionId)) job.chosenOptionId = null;
        if (job.state === 'draft') enter(job, 'quoted', 'agent');
        return undefined;
      });
    },
    async choose({ jobId, optionId, via = 'voice' }) {
      return change(jobId, (job) => {
        if (job.state !== 'quoted') return { ok: false, error: 'not_allowed' };
        if (!(job.options || []).some((o) => o.id === optionId)) return { ok: false, error: 'invalid' };
        if (job.chosenOptionId === optionId) return SAME;
        job.chosenOptionId = optionId;
        job.pick = { ...job.pick, via };
        return undefined;
      });
    },
    async showOptions({ jobId, reason }) {
      return change(jobId, (job) => {
        if (job.pick.onScreen) return SAME;
        job.pick = { ...job.pick, onScreen: true, reason, shownAt: iso() };
        return undefined;
      });
    },
    async flag({ jobId, reason }) {
      return change(jobId, (job) => (addFlag(job, reason) ? undefined : SAME));
    },
    async handover({ jobId }) {
      return change(jobId, (job) => (addFlag(job, 'handover') ? undefined : SAME));
    },
    async cancel({ jobId, reason = 'other', by = 'customer' }) {
      return change(jobId, (job) => {
        if (['cancelled', 'completed', 'rated', 'refunded'].includes(job.state)) return { ok: false, error: 'not_allowed' };
        const paid = job.payment && job.payment.status === 'paid';
        job.cancel = { by, reason, at: iso(), refundPaise: paid ? job.payment.amountPaise : 0 };
        if (paid) job.payment = { ...job.payment, status: 'refunded' };
        enter(job, 'cancelled', by);
        return undefined;
      });
    },
    async keepTrying({ jobId }) {
      return change(jobId, (job) => {
        if (job.state !== 'no_partner') return { ok: false, error: 'not_allowed' };
        enter(job, 'dispatching');
        return undefined;
      });
    },
    async ring({ jobId, reason, state = 'ringing', callId = null }) {
      return change(jobId, (job) => {
        job.rings = [...(job.rings || []), { id: `rg-${job.rings.length + 1}`, reasons: [reason], state, at: iso(), callId }];
        return undefined;
      });
    },
    async endRing({ jobId, ringId, state, callId = null }) {
      return change(jobId, (job) => {
        const r = (job.rings || []).find((x) => x.id === ringId);
        if (!r) return { ok: false, error: 'not_found', what: 'ring' };
        Object.assign(r, { state, endedAt: iso(), callId });
        return undefined;
      });
    },
    async addCall({ jobId, callId }) {
      return change(jobId, (job) => {
        job.callIds = [...new Set([...(job.callIds || []), callId])];
        job.callId = job.callId || callId;
        return undefined;
      });
    },
    async availability() {
      return { ok: true, pin: true, free: 2, km: 1.8, etaMin: 9 };
    },
    /* what the caller does on the screen */
    tap(jobId, line, expectOption) {
      const job = jobs.get(jobId);
      if (!job || job.state !== 'quoted' || !(job.options || []).length) return null;
      const title = String(line.text).replace(/^tapped:\s*/i, '');
      const opts = job.options;
      let o = opts.find((x) => x.title === title) || opts.find((x) => optionWord(x.title) === optionWord(title));
      if (!o && expectOption && expectOption.index) o = opts[expectOption.index - 1];
      if (!o || job.chosenOptionId === o.id) return null;
      job.chosenOptionId = o.id;
      job.pick = { ...job.pick, via: 'screen' };
      job.version += 1;
      return clone(job);
    },
    pay(jobId) {
      const job = jobs.get(jobId);
      if (!job || job.state !== 'quoted' || !job.chosenOptionId) return null;
      const o = job.options.find((x) => x.id === job.chosenOptionId);
      job.payment = { ...job.payment, status: 'paid', amountPaise: o ? (o.payNowPaise != null ? o.payNowPaise : o.totalPaise) : 0, ref: `replay-pay-${job.id}` };
      enter(job, 'paid', 'customer');
      job.version += 1;
      return clone(job);
    },
  };
}

/** A clock whose timers never keep the process alive. */
const clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    if (t && t.unref) t.unref();
    return t;
  },
  clearTimeout: (t) => clearTimeout(t),
};

/** The reader the live agent would use, without the end-of-call translation (not needed here). */
function readerFor() {
  const r = require('./agent-prompts').defaultReader();
  if (!r) return null;
  return { read: (...a) => r.read(...a), ...(typeof r.carSize === 'function' ? { carSize: (...a) => r.carSize(...a) } : {}) };
}

const words = (v) => (v == null ? 'none' : String(v).replace(/_/g, ' '));

/** Pass = same booked, same service, same option (when one was picked), same outcome. */
function compare(expect, got) {
  const diffs = [];
  if (Boolean(expect.booked) !== Boolean(got.booked)) diffs.push(expect.booked ? 'Booked before, not now' : 'Not booked before, booked now');
  if ((expect.service || null) !== (got.service || null)) diffs.push(`Service was ${words(expect.service)}, now ${words(got.service)}`);
  const want = expect.option;
  if (want) {
    const have = got.option;
    if (!have) diffs.push(`No option picked, expected ${want.index ? want.index : `“${want.title}”`}`);
    else if (want.index ? have.index !== want.index : optionWord(have.title) !== optionWord(want.title)) {
      diffs.push(want.index ? `Picked option ${have.index}, expected ${want.index}` : `Picked “${have.title}”, expected “${want.title}”`);
    }
  }
  if ((expect.outcome || null) !== (got.outcome || null)) diffs.push(`Ended ${words(expect.outcome)} before, now ${words(got.outcome)}`);
  return diffs;
}

/** One saved call through the current agent: { callId, pass, expect, got, diffs, transcript }. */
async function replayOne(c, { runId, n, reader }) {
  const { createAgent } = require('./agent');
  const box = sandbox();
  const jobId = `replay-${runId}-${n}`;
  const callId = `replay-${runId}-${n}-call`;
  box.create(jobId, c.start || { state: 'draft' });
  let published = null;
  let listener = null;
  const agent = createAgent({
    callId,
    session: { lang: c.lang, jobId },
    emit: () => {},
    clock,
    client: box,
    reader,
    assignWaitMs: 60_000,
    publish: (e) => {
      published = e.data; // caught, never published: learning must not see replays
    },
    log: { error: () => {}, warn: () => {}, log: () => {} },
  });
  // The agent listens for its job on the shared bus; a replay job lives only here,
  // so its listener is kept and fed directly. start() adds it before its first await,
  // and it is the last one added (anything added before it, like ring.js's own
  // watcher, goes on the bus as usual).
  const on = events.on;
  const added = [];
  events.on = (fn) => {
    added.push(fn);
  };
  let started;
  try {
    started = agent.start();
  } finally {
    events.on = on;
    listener = added.pop() || null;
    for (const fn of added) on(fn);
  }
  await started;
  const drain = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  const deliver = async (job) => {
    if (!job || !listener) return;
    listener({ type: 'job.updated', jobId, data: { job } });
    await drain();
  };
  for (const line of c.lines || []) {
    if (agent.inspect().over) break;
    if (line.who === 'screen') await deliver(box.tap(jobId, line, c.expect && c.expect.option));
    else await agent.onFinal({ text: line.text });
  }
  // The caller paid on the screen in the original call: pay for them when the agent got there.
  if (c.expect && c.expect.booked && !agent.inspect().over && agent.inspect().stage === 'pay') await deliver(box.pay(jobId));
  const summary = (await agent.end(c.expect && c.expect.outcome === 'dropped' ? 'connection_lost' : 'hangup')) || published || agent.summary;
  const job = box.jobs.get(jobId);
  const i = job && job.chosenOptionId ? (job.options || []).findIndex((o) => o.id === job.chosenOptionId) : -1;
  const got = {
    booked: (summary && summary.outcome) === 'paid',
    service: (summary && summary.service) || (job && job.service) || null,
    option: i >= 0 ? { index: i + 1, id: job.options[i].id, title: job.options[i].title } : null,
    outcome: (summary && summary.outcome) || null,
  };
  const diffs = compare(c.expect || {}, got);
  return {
    callId: c.callId,
    pass: diffs.length === 0,
    expect: c.expect,
    got,
    diffs,
    transcript: ((summary && summary.transcript) || []).map((t) => ({ who: t.who, text: t.text, ...(t.en ? { en: t.en } : {}), lane: t.lane || null })),
  };
}

let running = null;

/** Rerun every saved call through the current agent. One run at a time. */
async function run({ opId, by = 'Desk' } = {}) {
  const op = cleanOpId(opId);
  if (!op) return invalid(['opId'], 'Every change needs an opId.');
  const prev = db().prepare('SELECT data FROM od_replay_runs WHERE op_id = ?').get(op);
  if (prev) return { ok: true, run: JSON.parse(prev.data), replayed: true };
  if (running) return { ok: false, error: 'not_allowed', reason: 'running', message: 'A replay is running. Try again when it ends.' };
  const set = list().reverse(); // oldest saved first
  if (!set.length) return { ok: false, error: 'not_allowed', reason: 'empty', message: 'Save some calls to the replay set first.' };
  const t0 = Date.now();
  const runId = `rp-${crypto.randomUUID().slice(0, 8)}`;
  running = runId;
  try {
    const reader = readerFor();
    const results = [];
    for (let n = 0; n < set.length; n++) {
      try {
        results.push(await replayOne(set[n], { runId, n: n + 1, reader }));
      } catch (err) {
        results.push({ callId: set[n].callId, pass: false, expect: set[n].expect, got: null, diffs: [`The replay failed: ${String(err.message || err).slice(0, 200)}`], transcript: [] });
      }
    }
    const r = {
      runId,
      at: new Date(t0).toISOString(),
      by: String(by || 'Desk').slice(0, 80),
      promptVersion: promptVersion(),
      claude: Boolean(reader),
      passed: results.filter((x) => x.pass).length,
      total: results.length,
      ms: Date.now() - t0,
      results,
    };
    const conn = db();
    conn.prepare('INSERT INTO od_replay_runs (run_id, op_id, at, data) VALUES (?, ?, ?, ?)').run(runId, op, t0, JSON.stringify(r));
    conn.prepare('DELETE FROM od_replay_runs WHERE id NOT IN (SELECT id FROM od_replay_runs ORDER BY id DESC LIMIT ?)').run(MAX_RUNS_KEPT);
    return { ok: true, run: r };
  } finally {
    running = null;
  }
}

/** The runs, newest first. */
function runs({ limit = 10 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 10, 1), MAX_RUNS_KEPT);
  return db()
    .prepare('SELECT data FROM od_replay_runs ORDER BY id DESC LIMIT ?')
    .all(n)
    .map((r) => JSON.parse(r.data));
}

/** The newest run in short, for the desk's top strip; null when there is none. */
function latestRun() {
  try {
    const r = runs({ limit: 1 })[0];
    return r ? { runId: r.runId, at: r.at, promptVersion: r.promptVersion, passed: r.passed, total: r.total } : null;
  } catch {
    return null;
  }
}

module.exports = { list, add, remove, run, runs, latestRun, promptVersion, compare, caseOf };
