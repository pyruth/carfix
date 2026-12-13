'use strict';

/**
 * CarFix calling the customer back (contracts/ondemand.md section 9).
 *
 *   attach({ clock?, missedAfterMs? })   watch job.updated (events.on); idempotent
 *   detach()                            stop watching, clear the missed-ring timers
 *
 * When one of the four reasons happens to a job (mechanic found, late, no one
 * free, mechanic cancelled):
 *   - a call about this job is open: the agent in that call says it at once and
 *     records it as a ring in state spoken_in_call (recordSpoken). Nothing rings.
 *   - otherwise: client.ring(...) starts a ring, or adds the reason to the one
 *     already ringing (W1 keeps one ring at a time). After 30 s still ringing: missed.
 *
 * "News not yet heard" is read from the job itself, so it survives a restart and
 * needs no memory of earlier events: a reason is pending when it happened (the
 * timeline, or the late flag) after the last ring that carried that reason.
 *
 *   pendingNews(job)              -> ['partner_cancelled', 'assigned', ...]
 *   register(jobId, callId) / unregister(jobId, callId) / isOpen(jobId)
 *   recordSpoken({jobId, reasons, callId})   the news was said in an open call
 *   takeAnsweredRing(job)         the answered ring a new call should open with (once), or null
 */

const events = require('./events');
const client = require('./agent-client');

const REASONS = ['partner_cancelled', 'no_partner', 'late', 'assigned'];
const ON_THE_WAY = new Set(['assigned', 'en_route']);

const open = new Map(); // jobId -> Set of callIds
const usedRings = new Set(); // answered rings a call has already opened with
const timers = new Map(); // ringId -> timer
const answeredAt = new Map(); // `${jobId}/${ringId}` -> ISO time first seen answered
let listener = null;
let opts = { clock: { now: () => Date.now(), setTimeout, clearTimeout }, missedAfterMs: 30_000 };

const iso = (v) => (v == null ? '' : String(v));

function lastEntry(job, state) {
  const list = job.timeline || [];
  for (let i = list.length - 1; i >= 0; i--) if (list[i].state === state) return list[i];
  return null;
}

/**
 * Until when a ring's news was heard (or shown). W1 leaves endedAt null on an
 * answered ring, so the answer time is the ring's answeredAt when there is one,
 * else when this process first saw it answered (the answerRing job.updated).
 */
function heardUntil(job, r) {
  if (r.endedAt) return iso(r.endedAt);
  if (r.state !== 'answered') return '';
  if (r.answeredAt) return iso(r.answeredAt);
  const key = `${job.id}/${r.id}`;
  if (!answeredAt.has(key)) answeredAt.set(key, new Date(opts.clock.now()).toISOString());
  return answeredAt.get(key);
}

/** A ring already carries this reason for news that happened at `since`. */
function covered(job, reason, since) {
  return (job.rings || []).some(
    (r) => (r.reasons || []).includes(reason) && (r.state === 'ringing' || !since || iso(r.at) >= iso(since) || heardUntil(job, r) >= iso(since)),
  );
}

/** The news about this job that nobody has heard yet, most important first. */
function pendingNews(job) {
  if (!job || !job.state) return [];
  const out = [];
  const s = job.state;
  const pc = lastEntry(job, 'partner_cancelled');
  if (pc && ['partner_cancelled', 'dispatching', 'assigned', 'en_route', 'no_partner'].includes(s) && !covered(job, 'partner_cancelled', pc.at)) out.push('partner_cancelled');
  if (s === 'no_partner') {
    const n = lastEntry(job, 'no_partner');
    if (!covered(job, 'no_partner', n && n.at)) out.push('no_partner');
  }
  if (ON_THE_WAY.has(s)) {
    const late = (job.flags || []).find((f) => f.reason === 'late' && !f.resolvedAt);
    if (late && !covered(job, 'late', late.at)) out.push('late');
    const a = lastEntry(job, 'assigned');
    if (!covered(job, 'assigned', a && a.at)) out.push('assigned');
  }
  return out;
}

function register(jobId, callId) {
  if (!jobId) return;
  if (!open.has(jobId)) open.set(jobId, new Set());
  open.get(jobId).add(callId);
  attach(); // a call can only hear news while something watches for it
}

function unregister(jobId, callId) {
  const set = open.get(jobId);
  if (!set) return;
  set.delete(callId);
  if (!set.size) open.delete(jobId);
}

const isOpen = (jobId) => Boolean(open.get(jobId) && open.get(jobId).size);

const opIdFor = (job, reason, tag) => {
  const since = reason === 'late' ? ((job.flags || []).find((f) => f.reason === 'late') || {}).at : (lastEntry(job, reason) || {}).at;
  return `${tag}-${job.id}-${reason}-${since || 'x'}`;
};

/** News said in an open call: a ring in state spoken_in_call, so it never rings later. */
async function recordSpoken({ job, reasons, callId }) {
  let last = null;
  for (const reason of reasons) {
    const r = await client.ring({ opId: opIdFor(job, reason, 'said'), jobId: job.id, reason, state: 'spoken_in_call', callId });
    if (!r.ok) continue;
    last = r.job;
    const ringing = (r.job.rings || []).find((x) => x.state === 'ringing' && (x.reasons || []).includes(reason));
    if (ringing) {
      const e = await client.endRing({ opId: `said-end-${ringing.id}-${callId}`, jobId: job.id, ringId: ringing.id, state: 'spoken_in_call', callId });
      if (e.ok) last = e.job;
    }
  }
  return last;
}

/** The answered ring a new call about this job opens with, once. */
function takeAnsweredRing(job, { now = Date.now(), withinMs = 3 * 60_000 } = {}) {
  const rings = (job && job.rings) || [];
  for (let i = rings.length - 1; i >= 0; i--) {
    const r = rings[i];
    // W1's addCall puts the call that follows an answer on the ring: one with a callId was already heard.
    if (r.state !== 'answered' || r.callId || usedRings.has(`${job.id}/${r.id}`)) continue;
    const at = Date.parse(r.endedAt || r.at);
    if (Number.isFinite(at) && now - at > withinMs) return null;
    usedRings.add(`${job.id}/${r.id}`);
    return r;
  }
  return null;
}

function watchMissed(jobId, ring) {
  if (!ring || ring.state !== 'ringing' || timers.has(ring.id)) return;
  const t = opts.clock.setTimeout(async () => {
    timers.delete(ring.id);
    const job = await client.getJob(jobId);
    const now = job && (job.rings || []).find((r) => r.id === ring.id);
    if (now && now.state === 'ringing') await client.endRing({ opId: `missed-${jobId}-${ring.id}`, jobId, ringId: ring.id, state: 'missed' });
  }, opts.missedAfterMs);
  if (t && typeof t.unref === 'function') t.unref();
  timers.set(ring.id, t);
}

const inFlight = new Set();

async function onJob(job) {
  if (isOpen(job.id)) return; // the open call says it (agent.js)
  const reasons = pendingNews(job);
  for (const reason of reasons) {
    const opId = opIdFor(job, reason, 'ring');
    if (inFlight.has(opId)) continue;
    inFlight.add(opId);
    try {
      const r = await client.ring({ opId, jobId: job.id, reason });
      if (r.ok) watchMissed(job.id, (r.job.rings || []).find((x) => x.state === 'ringing'));
    } finally {
      setTimeout(() => inFlight.delete(opId), 5000).unref();
    }
  }
}

function attach({ clock, missedAfterMs } = {}) {
  if (clock) opts = { ...opts, clock };
  if (Number.isFinite(missedAfterMs)) opts = { ...opts, missedAfterMs };
  if (listener) return;
  listener = (e) => {
    if (!e || e.type !== 'job.updated') return;
    const job = e.data && e.data.job;
    if (!job || !job.id || String(job.id).startsWith('fx-')) return; // fixtures replayed on screen never ring
    onJob(job).catch((err) => console.warn(`[ring] ${job.id}: ${err.message}`));
  };
  events.on(listener);
}

function detach() {
  if (listener) events.off(listener);
  listener = null;
  for (const t of timers.values()) opts.clock.clearTimeout(t);
  timers.clear();
  inFlight.clear();
}

/** Tests: forget every open call and used ring. */
function reset() {
  detach();
  open.clear();
  usedRings.clear();
  answeredAt.clear();
}

module.exports = { attach, detach, reset, pendingNews, register, unregister, isOpen, recordSpoken, takeAnsweredRing, REASONS };
