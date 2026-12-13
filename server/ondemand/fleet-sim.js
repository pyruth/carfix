'use strict';

/**
 * Simulated partners (contracts/ondemand.md section 4). In this prototype every
 * partner is simulated, so the demo runs by itself. After a job is `assigned`:
 *
 *   en_route   5 s later
 *   moving     every 2 s toward the job, updating partner km, etaMin and etaAt (jobs.update)
 *   arrived    on reaching it
 *   started    10 s later (no OTP in this prototype)
 *   completed  after the package minutes (wash) or 20 minutes (breakdown, battery);
 *              at most 2 minutes when odDemoSpeed is above 1
 *
 * Every wait is divided by config.odDemoSpeed. The move tick stays at 2 s of real
 * time (so screens get one update every 2 s), and each tick covers 2 s x speed of
 * travel. hold(jobId, minutes) keeps the partner where they are for that many
 * travel minutes, and adds them to the arrival time. The job is flagged `late`
 * once, when etaAt is 10+ minutes past promisedEtaAt.
 *
 *   startSim() / stopSim()        listen for job.updated (W7 starts it with the server)
 *   hold(jobId, minutes)          dispatch.delay() and the dev "late" trigger
 *   drop(jobId) / dropAll()       stop simulating a job (partner cancel, tests)
 *   useJobs(fake), useClock(c)    test seams; dispatch.useJobs / useClock set them too
 *
 * The jobs backend (W1, ./jobs) is only reached through its contract interface
 * (get, list, update, move, flag) and loaded lazily, so this file works before W1 is merged.
 */

const crypto = require('node:crypto');
const config = require('../config');
const events = require('./events');
const geo = require('./geo');
const services = require('../data/services.json');

const EN_ROUTE_MS = 5000;
const TICK_MS = 2000;
const START_MS = 10_000;
const MIN_STEP_MS = 1000; // at any demo speed, each state shows for at least a second
const WORK_MIN_DEFAULT = 20; // breakdown and battery
const DEMO_MAX_WORK_MS = 2 * 60_000;
const LATE_MS = 10 * 60_000;
const ARRIVED_KM = 0.01;
const ACTIVE = new Set(['assigned', 'en_route', 'arrived', 'started']);

const REAL_CLOCK = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), now: () => Date.now() };
let clock = REAL_CLOCK;
let fakeJobs = null;
const jobs = () => fakeJobs || require('./jobs');

const sims = new Map(); // jobId -> { jobId, partnerId, pos, holdMs, lateFlagged, timer }
let listener = null;

function useJobs(fake) {
  fakeJobs = fake || null;
}
function useClock(c) {
  clock = c ? { setTimeout: (fn, ms) => c.setTimeout(fn, ms), clearTimeout: (t) => c.clearTimeout(t), now: () => c.now() } : REAL_CLOCK;
}

const speed = () => Math.max(1, Number(config.odDemoSpeed) || 1);
const wait = (ms) => Math.max(MIN_STEP_MS, ms / speed());
const iso = (ms = clock.now()) => new Date(ms).toISOString();
const op = (jobId, what) => `w2-sim-${jobId}-${what}-${crypto.randomUUID().slice(0, 8)}`;
const round1 = (x) => Math.round(x * 10) / 10;
const round6 = (x) => Math.round(x * 1e6) / 1e6;
const hasFlag = (job, reason) => (job.flags || []).some((f) => f.reason === reason);
const alive = (s) => sims.get(s.jobId) === s;
const warn = (jobId, err) => console.warn('[fleet-sim]', jobId, err && err.message ? err.message : err);

function later(s, ms, fn) {
  if (!alive(s)) return;
  s.timer = clock.setTimeout(() => {
    s.timer = null;
    Promise.resolve()
      .then(fn)
      .catch((err) => warn(s.jobId, err));
  }, Math.max(0, ms));
  if (s.timer && typeof s.timer.unref === 'function') s.timer.unref();
}

/** How long the work takes, in real ms. */
function workMs(job) {
  let min = WORK_MIN_DEFAULT;
  if (job.service === 'wash') {
    const id = (job.details && job.details.packageId) || job.chosenOptionId;
    const pk = services.services.wash.packages.find((p) => p.id === id);
    min = pk ? pk.minutes : 30;
  }
  const ms = (min * 60_000) / speed();
  return speed() > 1 ? Math.min(ms, DEMO_MAX_WORK_MS) : ms;
}

/** The job, if this simulation still owns it and it is in `state`. */
async function current(s, state) {
  if (!alive(s)) return null;
  const job = await jobs().get(s.jobId);
  if (!alive(s)) return null;
  if (!job || job.state !== state || !job.partner || job.partner.id !== s.partnerId) {
    drop(s.jobId, s);
    return null;
  }
  return job;
}

/** Start simulating an assigned job (idempotent for the same partner). */
function follow(job) {
  if (!job || !job.id || !job.partner || !ACTIVE.has(job.state)) return;
  const cur = sims.get(job.id);
  if (cur && cur.partnerId === job.partner.id) return;
  if (cur) drop(job.id);
  const s = { jobId: job.id, partnerId: job.partner.id, pos: { lat: job.partner.lat, lng: job.partner.lng }, holdMs: 0, lateFlagged: hasFlag(job, 'late'), timer: null };
  sims.set(job.id, s);
  if (job.state === 'assigned') later(s, wait(EN_ROUTE_MS), () => enRoute(s));
  else if (job.state === 'en_route') later(s, TICK_MS, () => tick(s));
  else if (job.state === 'arrived') later(s, wait(START_MS), () => startWork(s));
  else later(s, workMs(job), () => complete(s));
}

async function enRoute(s) {
  const job = await current(s, 'assigned');
  if (!job) return;
  const res = await jobs().move({ opId: op(s.jobId, 'en_route'), jobId: s.jobId, to: 'en_route', by: 'partner' });
  if (!res || !res.ok) return drop(s.jobId, s);
  later(s, TICK_MS, () => tick(s));
}

/** Write the partner card from the simulated position; flag late once. Returns the update result. */
async function refresh(s, job) {
  let res = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = geo.km(s.pos, job.location);
    const etaMin = geo.etaMin(left) + Math.ceil(s.holdMs / 60_000);
    const etaAt = iso(clock.now() + etaMin * 60_000);
    const partner = { ...job.partner, km: round1(left), etaMin, etaAt, lat: round6(s.pos.lat), lng: round6(s.pos.lng) };
    if (!alive(s)) return null;
    res = await jobs().update({ opId: op(s.jobId, 'moved'), jobId: s.jobId, expectedVersion: job.version, partner });
    if (res && res.ok) {
      events.publish({ type: 'partner.moved', jobId: s.jobId, partnerIds: [s.partnerId], data: { partnerId: s.partnerId, lat: partner.lat, lng: partner.lng, km: partner.km, etaMin, etaAt } });
      if (!s.lateFlagged && !hasFlag(res.job, 'late') && Date.parse(etaAt) - Date.parse(job.partner.promisedEtaAt) >= LATE_MS) {
        s.lateFlagged = true;
        const flagged = await jobs().flag({ opId: op(s.jobId, 'late'), jobId: s.jobId, reason: 'late' });
        if (flagged && flagged.ok) res = flagged;
      }
      return res;
    }
    if (!res || res.error !== 'stale_version') return res;
    // Something else changed the job (a ring, a flag): read it again and retry once.
    job = await jobs().get(s.jobId);
    if (!job || !ACTIVE.has(job.state) || !job.partner || job.partner.id !== s.partnerId) return res;
  }
  return res;
}

async function tick(s) {
  const job = await current(s, 'en_route');
  if (!job) return;
  let travelMs = TICK_MS * speed();
  if (s.holdMs > 0) {
    const used = Math.min(s.holdMs, travelMs);
    s.holdMs -= used;
    travelMs -= used;
  }
  s.pos = geo.stepToward(s.pos, job.location, (geo.STRAIGHT_KMH * travelMs) / 3_600_000);
  if (s.holdMs <= 0 && geo.km(s.pos, job.location) <= ARRIVED_KM) return arrive(s, job);
  await refresh(s, job);
  later(s, TICK_MS, () => tick(s));
}

async function arrive(s, job) {
  const partner = { ...job.partner, km: 0, etaMin: 0, etaAt: iso(), lat: job.location.lat, lng: job.location.lng };
  if (!alive(s)) return;
  const res = await jobs().move({ opId: op(s.jobId, 'arrived'), jobId: s.jobId, to: 'arrived', by: 'partner', patch: { partner } });
  if (!res || !res.ok) return drop(s.jobId, s);
  events.publish({ type: 'partner.moved', jobId: s.jobId, partnerIds: [s.partnerId], data: { partnerId: s.partnerId, lat: partner.lat, lng: partner.lng, km: 0, etaMin: 0, etaAt: partner.etaAt } });
  later(s, wait(START_MS), () => startWork(s));
}

async function startWork(s) {
  const job = await current(s, 'arrived');
  if (!job) return;
  const res = await jobs().move({ opId: op(s.jobId, 'started'), jobId: s.jobId, to: 'started', by: 'partner' });
  if (!res || !res.ok) return drop(s.jobId, s);
  later(s, workMs(job), () => complete(s));
}

async function complete(s) {
  const job = await current(s, 'started');
  if (!job) return;
  await jobs().move({ opId: op(s.jobId, 'completed'), jobId: s.jobId, to: 'completed', by: 'partner' });
  drop(s.jobId, s);
}

/** Hold the partner back by `minutes` of travel (dev "late" trigger). */
async function hold(jobId, minutes) {
  const job = await jobs().get(jobId);
  if (!job) return { ok: false, error: 'not_found', what: 'job' };
  const s = sims.get(jobId);
  if (!['assigned', 'en_route'].includes(job.state)) return { ok: false, error: 'not_allowed', reason: 'not_on_the_way', state: job.state, allowedActions: [] };
  if (!s) return { ok: false, error: 'not_allowed', reason: 'not_simulated', state: job.state, allowedActions: [] };
  s.holdMs += minutes * 60_000;
  const res = await refresh(s, job);
  return res && res.ok ? { ok: true, job: res.job, heldMin: minutes } : res || { ok: false, error: 'unavailable' };
}

function drop(jobId, only = null) {
  const s = sims.get(jobId);
  if (!s || (only && s !== only)) return;
  if (s.timer) clock.clearTimeout(s.timer);
  sims.delete(jobId);
}

function dropAll() {
  for (const id of [...sims.keys()]) drop(id);
}

/** After a restart, pick up jobs that were already on their way. */
async function resume() {
  let list;
  try {
    list = await jobs().list({});
  } catch {
    return; // the jobs backend (W1) is not there yet
  }
  for (const job of list || []) if (ACTIVE.has(job.state) && job.partner && !sims.has(job.id)) follow(job);
}

function startSim() {
  if (listener) return;
  listener = (e) => {
    if (e.type !== 'job.updated') return;
    const job = e.data && e.data.job;
    if (!job || !job.id) return;
    if (job.state === 'assigned' && job.partner) follow(job);
    else if (!ACTIVE.has(job.state) && sims.has(job.id)) drop(job.id);
  };
  events.on(listener);
  setImmediate(() => resume().catch((err) => warn('resume', err)));
}

function stopSim() {
  if (listener) events.off(listener);
  listener = null;
  dropAll();
}

const simulated = () => [...sims.keys()];

module.exports = { startSim, stopSim, hold, drop, dropAll, follow, useJobs, useClock, workMs, simulated, TICK_MS, EN_ROUTE_MS, START_MS, LATE_MS };
