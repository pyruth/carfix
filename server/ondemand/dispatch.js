'use strict';

/**
 * Dispatch: the nearest free partner, found in waves shown as distance rings
 * (contracts/ondemand.md section 4).
 *
 *   wave 1: within 3 km, the 3 nearest
 *   wave 2: within 6 km, the 5 nearest
 *   wave 3: within 10 km, the 10 nearest
 *
 * Who counts: online, the right skill, the battery spec in stock (battery only),
 * not on another open job, not in dispatch.excludedPartnerIds. In the first wave
 * with anyone in it, the nearest says yes after 6 s; the job is `assigned` to
 * them and the other offers become `taken`. A wave with nobody lasts 9 s. Every
 * wave is recorded in dispatch.waves (the empty ones too) and published as
 * `dispatch.wave`. Nobody after wave 3: `no_partner`, flagged. Every wait is
 * divided by config.odDemoSpeed, and a wave is never shorter than 3 s.
 *
 *   attach() / detach()         listen for job.updated in state `paid` and start (once per job and round)
 *   start(jobId)                paid -> dispatching, then the waves
 *   keepTrying({opId, jobId})   no_partner -> dispatching (round + 1), at most twice
 *   partnerCancel(jobId)        assigned|en_route -> partner_cancelled (flagged) -> dispatching without them
 *   delay(jobId, minutes)       the partner runs late (fleet-sim.hold)
 *   stopAll()                   stop every running dispatch and simulation (tests)
 *   useJobs(fake), useClock({setTimeout, clearTimeout, now}), usePartners(list)   test seams
 *
 * The jobs backend (W1, ./jobs) is reached only through its contract interface
 * (get, list, update, move, flag) and loaded lazily inside functions.
 */

const crypto = require('node:crypto');
const config = require('../config');
const events = require('./events');
const geo = require('./geo');
const fleetSim = require('./fleet-sim');
const services = require('../data/services.json');
const PARTNERS = require('../data/partners.json').partners;

const WAVES = [
  { n: 1, radiusKm: 3, size: 3 },
  { n: 2, radiusKm: 6, size: 5 },
  { n: 3, radiusKm: 10, size: 10 },
];
const ACCEPT_MS = 6000; // the nearest in a wave says yes
const EMPTY_WAVE_MS = 9000; // a wave with nobody in it
const MIN_WAVE_MS = 3000; // so the screen can show each ring
const MAX_KEEP_TRYING = 2;
const BUSY = new Set(['assigned', 'en_route', 'arrived', 'started']);

const REAL_CLOCK = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), now: () => Date.now() };
let clock = REAL_CLOCK;
let fakeJobs = null;
let partners = PARTNERS;
const jobs = () => fakeJobs || require('./jobs');

const runs = new Map(); // jobId -> { round, timer }: a dispatch in progress
const startedRounds = new Set(); // `${jobId}:${round}` started from `paid`
const reserved = new Map(); // partnerId -> jobId while an assignment is being written
const replies = new Map(); // keepTrying opId -> its first result
let listener = null;

function useJobs(fake) {
  fakeJobs = fake || null;
  fleetSim.useJobs(fake);
}
function useClock(c) {
  clock = c ? { setTimeout: (fn, ms) => c.setTimeout(fn, ms), clearTimeout: (t) => c.clearTimeout(t), now: () => c.now() } : REAL_CLOCK;
  fleetSim.useClock(c);
}
/** Tests: dispatch against a small list of partners instead of partners.json. */
function usePartners(list) {
  partners = list || PARTNERS;
}

const speed = () => Math.max(1, Number(config.odDemoSpeed) || 1);
const waveMs = (ms) => Math.max(MIN_WAVE_MS, ms / speed());
const iso = (ms = clock.now()) => new Date(ms).toISOString();
const op = (jobId, what) => `w2-${jobId}-${what}-${crypto.randomUUID().slice(0, 8)}`;
const clone = (x) => JSON.parse(JSON.stringify(x));
const round1 = (x) => Math.round(x * 10) / 10;
const warn = (jobId, err) => console.warn('[dispatch]', jobId, err && err.message ? err.message : err);
const notFound = () => ({ ok: false, error: 'not_found', what: 'job' });
const alive = (jobId, round) => Boolean(runs.get(jobId) && runs.get(jobId).round === round);

/* ---------- who counts ---------- */

/** The battery size the job needs: details.spec, else the chosen option, else the car's fitment or segment. */
function batterySpec(job) {
  const d = job.details || {};
  if (d.spec) return d.spec;
  const chosen = (job.options || []).find((o) => o.id === job.chosenOptionId);
  const m = chosen && /(\d+Ah)/.exec(`${chosen.id} ${chosen.title || ''}`);
  if (m) return m[1];
  const b = services.services.battery;
  const car = job.car || {};
  return b.fitment[`${car.carId}|${car.fuel}`] || (b.segmentSpec || {})[car.segment] || null;
}

/** Partners on another open job (or being assigned to one right now). */
async function busyPartners(exceptJobId) {
  const busy = new Set();
  for (const [pid, jid] of reserved) if (jid !== exceptJobId) busy.add(pid);
  for (const j of (await jobs().list({})) || []) {
    if (j.id !== exceptJobId && BUSY.has(j.state) && j.partner && j.partner.id) busy.add(j.partner.id);
  }
  return busy;
}

/** Everyone who counts for this job, nearest first: [{ p, km }]. */
async function candidates(job) {
  const loc = job.location;
  if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lng)) return [];
  const spec = job.service === 'battery' ? batterySpec(job) : null;
  const excluded = new Set((job.dispatch && job.dispatch.excludedPartnerIds) || []);
  const busy = await busyPartners(job.id);
  return partners
    .filter((p) => p.online && (p.skills || []).includes(job.service) && (!spec || (p.batteryStock || []).includes(spec)) && !excluded.has(p.id) && !busy.has(p.id))
    .map((p) => ({ p, km: geo.km(loc, p.home) }))
    .sort((a, b) => a.km - b.km || (a.p.id < b.p.id ? -1 : 1));
}

/* ---------- timers ---------- */

function later(jobId, round, ms, fn) {
  const run = runs.get(jobId);
  if (!run || run.round !== round) return;
  run.timer = clock.setTimeout(() => {
    run.timer = null;
    Promise.resolve()
      .then(fn)
      .catch((err) => {
        warn(jobId, err);
        stop(jobId, round);
      });
  }, ms);
  if (run.timer && typeof run.timer.unref === 'function') run.timer.unref();
}

function stop(jobId, round = null) {
  const run = runs.get(jobId);
  if (!run || (round != null && run.round !== round)) return;
  if (run.timer) clock.clearTimeout(run.timer);
  runs.delete(jobId);
}

/* ---------- the waves ---------- */

function freshDispatch(job, round, extra = {}) {
  const prev = job.dispatch || {};
  return {
    rule: 'nearest',
    round,
    wave: 0,
    startedAt: iso(),
    waves: [],
    offers: [],
    assignedPartnerId: null,
    excludedPartnerIds: [...(prev.excludedPartnerIds || [])],
    scoreBreakdown: null,
    keptTrying: prev.keptTrying || 0, // added field: how many "keep trying" rounds were used (at most 2)
    ...extra,
  };
}

/** Close the open wave and open wave i in `d`: offers to the nearest who count. */
function openWave(d, jobId, i, list, at) {
  const w = WAVES[i];
  const last = d.waves[d.waves.length - 1];
  if (last && !last.endedAt) last.endedAt = at;
  const asked = list.filter((c) => c.km <= w.radiusKm).slice(0, w.size);
  const wave = { n: w.n, radiusKm: w.radiusKm, asked: asked.length, startedAt: at, endedAt: null };
  d.wave = w.n;
  d.waves.push(wave);
  const offers = asked.map((c) => ({ id: `of-${jobId}-${d.round}-${w.n}-${c.p.id.replace(/^p-/, '')}`, partnerId: c.p.id, wave: w.n, channel: 'push', sentAt: at, answer: null, answeredAt: null }));
  d.offers.push(...offers);
  return { asked, offers, wave };
}

/** Publish the wave and wait: 6 s for the nearest to say yes, or 9 s when nobody was asked. */
function afterOpen(jobId, round, i, opened) {
  events.publish({ type: 'dispatch.wave', jobId, partnerIds: opened.asked.map((c) => c.p.id), data: { round, wave: opened.wave, offers: opened.offers } });
  if (opened.asked.length) later(jobId, round, waveMs(ACCEPT_MS), () => accept(jobId, round, i));
  else later(jobId, round, waveMs(EMPTY_WAVE_MS), () => next(jobId, round, i));
}

/** The job, while this round of dispatch still owns it. */
async function current(jobId, round) {
  if (!alive(jobId, round)) return null;
  const job = await jobs().get(jobId);
  if (!alive(jobId, round)) return null;
  if (!job || job.state !== 'dispatching' || !job.dispatch || job.dispatch.round !== round) {
    stop(jobId, round); // cancelled, or moved on by someone else
    return null;
  }
  return job;
}

/** Read, change and write job.dispatch; retried when something else changed the job meanwhile. */
async function writeDispatch(jobId, round, change) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const job = await current(jobId, round);
    if (!job) return null;
    const d = clone(job.dispatch);
    const extra = await change(d, job);
    if (!alive(jobId, round)) return null;
    const res = await jobs().update({ opId: op(jobId, `dispatch-r${round}`), jobId, expectedVersion: job.version, dispatch: d });
    if (res && res.ok) return { job: res.job, extra };
    if (!res || res.error !== 'stale_version') {
      warn(jobId, `dispatch update refused: ${res && res.error}`);
      stop(jobId, round);
      return null;
    }
  }
  stop(jobId, round);
  return null;
}

/** Move to `dispatching` with wave 1 already open, then run the waves. */
async function begin(job, { round, by, extra = {} }) {
  if (runs.has(job.id)) return { ok: false, error: 'not_allowed', reason: 'already_dispatching', state: job.state, allowedActions: [] };
  const run = { round, timer: null };
  runs.set(job.id, run); // claimed before any await, so a second caller can't start a parallel run
  const d = freshDispatch(job, round, extra);
  let res;
  try {
    const opened = openWave(d, job.id, 0, await candidates({ ...job, dispatch: d }), d.startedAt);
    res = await jobs().move({ opId: op(job.id, `dispatching-r${round}`), jobId: job.id, to: 'dispatching', by, patch: { dispatch: d, partner: null } });
    if (res && res.ok && runs.get(job.id) === run) afterOpen(job.id, round, 0, opened);
  } finally {
    if (!res || !res.ok) {
      if (runs.get(job.id) === run) runs.delete(job.id);
    }
  }
  return res || { ok: false, error: 'unavailable' };
}

/**
 * A job already `dispatching` with no run here: left over from a restart, or moved
 * there by someone else. Run the waves again from wave 1 (a fact update, no move).
 */
async function adopt(job) {
  if (runs.has(job.id)) return { ok: true, job };
  const round = Math.max(1, (job.dispatch && job.dispatch.round) || 0);
  const run = { round, timer: null };
  runs.set(job.id, run);
  let res;
  try {
    const d = freshDispatch(job, round);
    const opened = openWave(d, job.id, 0, await candidates({ ...job, dispatch: d }), d.startedAt);
    res = await jobs().update({ opId: op(job.id, `adopt-r${round}`), jobId: job.id, dispatch: d });
    if (res && res.ok && runs.get(job.id) === run) afterOpen(job.id, round, 0, opened);
  } finally {
    if (!res || !res.ok) {
      if (runs.get(job.id) === run) runs.delete(job.id);
    }
  }
  return res || { ok: false, error: 'unavailable' };
}

/** The wave after wave i, or no_partner after wave 3. `before(d)` changes the dispatch in the same write. */
async function next(jobId, round, i, before = null) {
  if (i + 1 >= WAVES.length) return noPartner(jobId, round, before);
  const w = await writeDispatch(jobId, round, async (d, job) => {
    if (before) before(d);
    return openWave(d, jobId, i + 1, await candidates({ ...job, dispatch: d }), iso());
  });
  if (w) afterOpen(jobId, round, i + 1, w.extra);
}

async function noPartner(jobId, round, before = null) {
  const job = await current(jobId, round);
  if (!job) return;
  const d = clone(job.dispatch);
  if (before) before(d);
  const last = d.waves[d.waves.length - 1];
  if (last && !last.endedAt) last.endedAt = iso();
  stop(jobId, round);
  const res = await jobs().move({ opId: op(jobId, `no_partner-r${round}`), jobId, to: 'no_partner', by: 'system', patch: { dispatch: d } });
  if (!res || !res.ok) return warn(jobId, `no_partner refused: ${res && res.error}`);
  await jobs().flag({ opId: op(jobId, `flag-no_partner-r${round}`), jobId, reason: 'no_partner' });
}

/** Wave i's nearest free partner says yes; the other offers are taken. */
async function accept(jobId, round, i) {
  const job = await current(jobId, round);
  if (!job) return;
  const n = WAVES[i].n;
  const busy = await busyPartners(jobId);
  const pick = job.dispatch.offers
    .filter((o) => o.wave === n && o.answer == null)
    .map((o) => partners.find((p) => p.id === o.partnerId))
    .filter((p) => p && p.online && !busy.has(p.id))
    .map((p) => ({ p, km: geo.km(job.location, p.home) }))
    .sort((a, b) => a.km - b.km || (a.p.id < b.p.id ? -1 : 1))[0];
  const at = iso();
  const answer = (d) => {
    for (const o of d.offers) {
      if (o.wave !== n || o.answer != null) continue;
      o.answer = pick && o.partnerId === pick.p.id ? 'accepted' : 'taken';
      o.answeredAt = at;
    }
    const wave = d.waves[d.waves.length - 1];
    if (wave && !wave.endedAt) wave.endedAt = at;
  };
  // Everyone asked was taken by another job in the meantime: go on to the next wave.
  if (!pick) return next(jobId, round, i, answer);

  const d = clone(job.dispatch);
  answer(d);
  d.assignedPartnerId = pick.p.id;
  const etaMin = geo.etaMin(pick.km);
  const etaAt = iso(clock.now() + etaMin * 60_000);
  const partner = { id: pick.p.id, firstName: pick.p.firstName, rating: pick.p.rating, km: round1(pick.km), etaMin, etaAt, promisedEtaAt: etaAt, lat: pick.p.home.lat, lng: pick.p.home.lng };
  if (!alive(jobId, round)) return;
  stop(jobId, round);
  reserved.set(pick.p.id, jobId);
  let res;
  try {
    res = await jobs().move({ opId: op(jobId, `assigned-r${round}`), jobId, to: 'assigned', by: 'system', patch: { dispatch: d, partner } });
  } finally {
    reserved.delete(pick.p.id);
  }
  if (!res || !res.ok) return warn(jobId, `assigned refused: ${res && res.error}`);
  const waveOffers = d.offers.filter((o) => o.wave === n);
  events.publish({ type: 'dispatch.answer', jobId, partnerIds: waveOffers.map((o) => o.partnerId), data: { round, wave: n, offers: waveOffers } });
  events.publish({ type: 'job.assigned', jobId, partnerIds: [pick.p.id], data: { partner } });
}

/* ---------- commands ---------- */

/** paid -> dispatching, then the waves. Once per job and round; a second call changes nothing. */
async function start(jobId) {
  const job = await jobs().get(jobId);
  if (!job) return notFound();
  if (job.state === 'dispatching') return runs.has(jobId) ? { ok: true, job } : adopt(job);
  if (job.state !== 'paid') return { ok: false, error: 'not_allowed', reason: 'not_paid', state: job.state, allowedActions: [] };
  const prevRound = (job.dispatch && job.dispatch.round) || 0;
  const key = `${jobId}:${prevRound}`;
  if (startedRounds.has(key) || runs.has(jobId)) return { ok: true, job };
  startedRounds.add(key);
  const res = await begin(job, { round: prevRound + 1, by: 'system' });
  if (!res.ok) startedRounds.delete(key);
  return res;
}

/** "Keep trying" rounds used so far: from the timeline (no_partner -> dispatching) or dispatch.keptTrying. */
function triesUsed(job) {
  const t = job.timeline || [];
  let n = 0;
  for (let i = 1; i < t.length; i++) if (t[i].state === 'dispatching' && t[i - 1].state === 'no_partner') n++;
  return Math.max(n, (job.dispatch && job.dispatch.keptTrying) || 0);
}

/** no_partner -> dispatching with round + 1, at most twice. Same opId: the first result. */
function keepTrying(arg = {}) {
  const { opId = null, jobId } = typeof arg === 'string' ? { jobId: arg } : arg;
  if (opId && replies.has(opId)) return replies.get(opId);
  const result = (async () => {
    const job = await jobs().get(jobId);
    if (!job) return notFound();
    if (job.state !== 'no_partner') return { ok: false, error: 'not_allowed', reason: 'not_no_partner', state: job.state, allowedActions: [] };
    const used = triesUsed(job);
    if (used >= MAX_KEEP_TRYING) return { ok: false, error: 'not_allowed', reason: 'keep_trying_limit', triesUsed: used, allowedActions: ['cancel', 'handover'] };
    return begin(job, { round: ((job.dispatch && job.dispatch.round) || 0) + 1, by: 'customer', extra: { keptTrying: used + 1 } });
  })();
  if (opId) {
    replies.set(opId, result);
    if (replies.size > 1000) replies.delete(replies.keys().next().value);
  }
  return result;
}

/** The assigned partner cancels: partner_cancelled (flagged), then at once dispatching again without them. */
async function partnerCancel(jobId) {
  const job = await jobs().get(jobId);
  if (!job) return notFound();
  if (!['assigned', 'en_route'].includes(job.state)) return { ok: false, error: 'not_allowed', reason: 'no_partner_on_the_way', state: job.state, allowedActions: [] };
  const pid = (job.partner && job.partner.id) || (job.dispatch && job.dispatch.assignedPartnerId);
  fleetSim.drop(jobId);
  const d = clone(job.dispatch || {});
  d.excludedPartnerIds = [...new Set([...(d.excludedPartnerIds || []), pid].filter(Boolean))];
  const cancelled = await jobs().move({ opId: op(jobId, 'partner_cancelled'), jobId, to: 'partner_cancelled', by: 'partner', patch: { dispatch: d } });
  if (!cancelled || !cancelled.ok) return cancelled || { ok: false, error: 'unavailable' };
  const flagged = await jobs().flag({ opId: op(jobId, 'flag-partner_cancelled'), jobId, reason: 'partner_cancelled' });
  const now = (flagged && flagged.ok && flagged.job) || cancelled.job;
  return begin(now, { round: (d.round || 0) + 1, by: 'system' });
}

/** The partner runs late by `minutes` (default 15): held back, and the arrival time moves. */
async function delay(jobId, minutes = 15) {
  const m = Number(minutes);
  return fleetSim.hold(jobId, Number.isFinite(m) && m > 0 ? Math.min(m, 180) : 15);
}

/* ---------- listening ---------- */

/** After a restart: start paid jobs, and run the waves again for jobs left dispatching. */
async function resume() {
  let list;
  try {
    list = await jobs().list({});
  } catch {
    return; // the jobs backend (W1) is not there yet
  }
  for (const job of list || []) {
    if (job.state === 'paid' || (job.state === 'dispatching' && !runs.has(job.id))) start(job.id).catch((err) => warn(job.id, err));
  }
}

function attach() {
  if (listener) return;
  listener = (e) => {
    if (e.type !== 'job.updated') return;
    const job = e.data && e.data.job;
    if (!job || !job.id || job.state !== 'paid') return;
    if (startedRounds.has(`${job.id}:${(job.dispatch && job.dispatch.round) || 0}`) || runs.has(job.id)) return;
    // After the payment's own write has finished, not inside it.
    setImmediate(() => start(job.id).catch((err) => warn(job.id, err)));
  };
  events.on(listener);
  setImmediate(() => resume().catch((err) => warn('resume', err)));
}

function detach() {
  if (listener) events.off(listener);
  listener = null;
}

function stopAll() {
  for (const id of [...runs.keys()]) stop(id);
  startedRounds.clear();
  reserved.clear();
  replies.clear();
  fleetSim.dropAll();
}

const running = () => [...runs.keys()];

module.exports = {
  attach,
  detach,
  start,
  keepTrying,
  partnerCancel,
  delay,
  stopAll,
  useJobs,
  useClock,
  usePartners,
  candidates,
  batterySpec,
  triesUsed,
  running,
  WAVES,
  ACCEPT_MS,
  EMPTY_WAVE_MS,
  MIN_WAVE_MS,
  MAX_KEEP_TRYING,
};
