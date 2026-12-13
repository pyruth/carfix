'use strict';

/**
 * The voice agent's commands into the on-demand app (contracts/ondemand.md
 * sections 7 and 11). In-process, no HTTP: each command loads ./jobs (W1) or
 * ./dispatch (W2) with require inside the function, so this branch works before
 * they are merged.
 *
 *   getServices()              services.json
 *   getJob(id)                 the job, or null (fixtures fx-<name> when jobs.js is not there yet)
 *   updateJob({opId, jobId, expectedVersion?, ...facts})
 *   quote({opId, jobId, expectedVersion?})
 *   choose({opId, jobId, optionId, via})     via "voice" from the agent
 *   showOptions({opId, jobId, reason})
 *   flag({opId, jobId, reason})
 *   handover({opId, jobId, reason})          jobs.handover when there is one, else the flag "handover"
 *   cancel({opId, jobId, reason, by?, via?})
 *   keepTrying({opId, jobId})                dispatch.js
 *   ring({opId, jobId, reason, state?, callId?})
 *   endRing({opId, jobId, ringId, state, callId?})
 *   addCall({jobId, callId})
 *   availability({jobId})   who could take the job right now, by dispatch's own rules (a preview:
 *                           nobody is asked or held) -> { ok, pin, free, km, etaMin }
 *
 * Every command resolves { ok: true, job } or { ok: false, error, ... } and never
 * throws: a missing module or a thrown error becomes { ok: false, error: 'unavailable' }.
 *
 *   useBackend(fake)   tests: one object with the jobs.js and dispatch.js functions; null to undo
 */

let backend = null;

function useBackend(fake) {
  backend = fake || null;
}

function load(name) {
  if (backend) return backend;
  try {
    return require(name === 'dispatch' ? './dispatch' : './jobs');
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(`/${name}`)) return null;
    throw err;
  }
}

async function run(name, fn, args) {
  let mod;
  try {
    mod = load(name);
  } catch (err) {
    console.warn(`[ondemand-agent] ${name}.js failed to load: ${err.message}`);
    return { ok: false, error: 'unavailable' };
  }
  if (!mod || typeof mod[fn] !== 'function') return { ok: false, error: 'unavailable', what: `${name}.${fn}` };
  try {
    const r = await mod[fn](args);
    if (r && typeof r === 'object' && 'ok' in r) return r;
    return r ? { ok: true, job: r.job || r } : { ok: false, error: 'not_found' };
  } catch (err) {
    console.warn(`[ondemand-agent] ${name}.${fn} threw: ${err.message}`);
    return { ok: false, error: 'unavailable' };
  }
}

const getServices = () => require('../data/services.json');

async function getJob(id) {
  let mod = null;
  try {
    mod = load('jobs');
  } catch {
    mod = null;
  }
  if (mod && typeof mod.get === 'function') {
    try {
      const j = await mod.get(id);
      if (j) return j.job && j.job.id ? j.job : j;
    } catch (err) {
      console.warn(`[ondemand-agent] jobs.get threw: ${err.message}`);
    }
  }
  return require('./fixtures').byId(id);
}

const updateJob = (a) => run('jobs', 'update', a);
const quote = (a) => run('jobs', 'quote', a);
const choose = (a) => run('jobs', 'choose', { via: 'voice', ...a });
const showOptions = (a) => run('jobs', 'showOptions', a);
const flag = (a) => run('jobs', 'flag', a);
const cancel = (a) => run('jobs', 'cancel', { by: 'customer', via: 'voice', ...a });
const ring = (a) => run('jobs', 'ring', a);
const endRing = (a) => run('jobs', 'endRing', a);
const keepTrying = (a) => run('dispatch', 'keepTrying', a);

async function handover(a) {
  const mod = (() => {
    try {
      return load('jobs');
    } catch {
      return null;
    }
  })();
  if (mod && typeof mod.handover === 'function') return run('jobs', 'handover', a);
  return run('jobs', 'flag', { opId: a.opId, jobId: a.jobId, reason: 'handover' });
}

async function addCall(a) {
  const r = await run('jobs', 'addCall', a);
  return r;
}

/**
 * Is anyone free for this job right now? The free partners dispatch would ask
 * (dispatch.candidates), within the last wave's radius. { ok: true, pin: false }
 * when there is no pin yet; free: 0 when no one is free; else the nearest one's
 * km and minutes, worked out as dispatch does (geo.etaMin).
 */
async function availability({ jobId }) {
  let d = null;
  try {
    d = load('dispatch');
  } catch {
    d = null;
  }
  if (!d || typeof d.candidates !== 'function') return { ok: false, error: 'unavailable' };
  try {
    const job = await getJob(jobId);
    if (!job) return { ok: false, error: 'not_found' };
    const loc = job.location;
    if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lng)) return { ok: true, pin: false };
    const waves = Array.isArray(d.WAVES) && d.WAVES.length ? d.WAVES : [{ radiusKm: 10 }];
    const maxKm = waves[waves.length - 1].radiusKm;
    const near = ((await d.candidates(job)) || []).filter((c) => c.km <= maxKm);
    if (!near.length) return { ok: true, pin: true, free: 0 };
    const km = near[0].km;
    return { ok: true, pin: true, free: near.length, km: Math.round(km * 10) / 10, etaMin: Math.max(1, require('./geo').etaMin(km)) };
  } catch (err) {
    console.warn(`[ondemand-agent] availability failed: ${err.message}`);
    return { ok: false, error: 'unavailable' };
  }
}

module.exports = {
  useBackend,
  getServices,
  getJob,
  updateJob,
  quote,
  choose,
  showOptions,
  flag,
  handover,
  cancel,
  keepTrying,
  ring,
  endRing,
  addCall,
  availability,
};
