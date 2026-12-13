'use strict';

// W2: dispatch in waves, the nearest free partner, keep trying, partner cancel,
// late, demo speed, and simulated partners (contracts/ondemand.md section 4).
// Runs on a fake clock and a small in-memory jobs store that follows the moves
// table in section 2, so it doesn't need W1's jobs.js.

process.env.DATABASE_FILE = ':memory:';
process.env.SUPABASE_URL = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../server/config');
const store = require('../server/ondemand/store');
const events = require('../server/ondemand/events');
const geo = require('../server/ondemand/geo');
const dispatch = require('../server/ondemand/dispatch');
const fleetSim = require('../server/ondemand/fleet-sim');

store.useDatabase(':memory:');

const T0 = Date.parse('2026-12-13T05:00:00Z');
const MIN = 60_000;
const C = { lat: 12.95, lng: 77.6 };
const KM_PER_DEG_LAT = (2 * Math.PI * 6371) / 360;
const ECITY = { lat: 12.8452, lng: 77.6602 };

/* ---------- a fake clock ---------- */

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};

function fakeClock(start = T0) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { id, at: now + Math.max(0, Number(ms) || 0), fn });
      return { id, unref() {} };
    },
    clearTimeout(h) {
      if (h) timers.delete(h.id);
    },
    async advance(ms) {
      const end = now + ms;
      await flush();
      for (;;) {
        let next = null;
        for (const t of timers.values()) if (t.at <= end && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

/* ---------- a fake jobs store (contract section 11), following the moves in section 2 ---------- */

const MOVES = {
  draft: ['quoted', 'cancelled'],
  quoted: ['quoted', 'paid', 'cancelled'],
  paid: ['dispatching', 'cancelled'],
  dispatching: ['assigned', 'no_partner', 'cancelled'],
  no_partner: ['dispatching', 'cancelled'],
  assigned: ['en_route', 'partner_cancelled', 'cancelled'],
  en_route: ['arrived', 'partner_cancelled', 'cancelled'],
  arrived: ['started'],
  started: ['completed'],
  partner_cancelled: ['dispatching', 'cancelled'],
  cancelled: ['refunded'],
};
const FACTS = ['location', 'car', 'safety', 'details', 'pick', 'partner', 'dispatch'];
const copy = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

function fakeJobs(clock) {
  const db = new Map();
  const ops = new Map();
  const iso = () => new Date(clock.now()).toISOString();
  const publish = (job) => events.publish({ type: 'job.updated', jobId: job.id, partnerIds: job.partner ? [job.partner.id] : [], data: { job: copy(job) } });
  const save = (job) => {
    job.version += 1;
    job.updatedAt = iso();
    publish(job);
    return { ok: true, job: copy(job) };
  };
  const once = (opId, fn) => {
    if (opId && ops.has(opId)) return ops.get(opId);
    const r = fn();
    if (opId) ops.set(opId, r);
    return r;
  };
  const missing = { ok: false, error: 'not_found', what: 'job' };
  // Like W1's jobs.js: objects merge one level deep, a flag is added once while open,
  // and entering a state does what the contract says happens with it.
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const merge = (job, k, v) => (job[k] = isObj(job[k]) && isObj(v) ? { ...job[k], ...copy(v) } : copy(v));
  const addFlag = (job, reason) => {
    if (job.flags.some((f) => f.reason === reason && !f.resolvedAt)) return false;
    job.flags.push({ reason, at: iso() });
    events.publish({ type: 'job.flagged', jobId: job.id, data: { reason } });
    return true;
  };
  const resolve = (job, reasons) => job.flags.forEach((f) => reasons.includes(f.reason) && !f.resolvedAt && (f.resolvedAt = iso()));
  const keepTries = (job) => job.timeline.filter((t, i) => i > 0 && t.state === 'dispatching' && job.timeline[i - 1].state === 'no_partner').length;
  return {
    put(job) {
      db.set(job.id, copy(job));
      publish(db.get(job.id));
      return copy(job);
    },
    republish: (id) => publish(db.get(id)),
    get: (id) => (db.has(id) ? copy(db.get(id)) : null),
    list: ({ state } = {}) => [...db.values()].filter((j) => !state || j.state === state).reverse().map(copy),
    update: ({ opId, jobId, expectedVersion, ...facts }) =>
      once(opId, () => {
        const job = db.get(jobId);
        if (!job) return missing;
        if (expectedVersion != null && expectedVersion !== job.version) return { ok: false, error: 'stale_version', current: copy(job) };
        for (const k of FACTS) if (facts[k] !== undefined) merge(job, k, facts[k]);
        return save(job);
      }),
    move: ({ opId, jobId, to, by, patch = {} }) =>
      once(opId, () => {
        const job = db.get(jobId);
        if (!job) return missing;
        const allowed = MOVES[job.state] || [];
        if (!allowed.includes(to)) return { ok: false, error: 'not_allowed', reason: 'not_from_here', state: job.state, allowedActions: allowed };
        if (job.state === 'no_partner' && to === 'dispatching' && keepTries(job) >= 2) return { ok: false, error: 'not_allowed', reason: 'keep_trying_limit', allowedActions: ['cancelled'] };
        const from = job.state;
        const prevPartnerId = (job.partner && job.partner.id) || job.dispatch.assignedPartnerId || null;
        for (const [k, v] of Object.entries(patch)) if (v !== undefined) merge(job, k, v);
        job.state = to;
        job.timeline.push({ state: to, at: iso(), by });
        if (to === 'dispatching') {
          if (from === 'partner_cancelled' && prevPartnerId && !job.dispatch.excludedPartnerIds.includes(prevPartnerId)) job.dispatch.excludedPartnerIds.push(prevPartnerId);
          job.partner = null;
        }
        if (to === 'no_partner') addFlag(job, 'no_partner');
        if (to === 'partner_cancelled') addFlag(job, 'partner_cancelled');
        if (to === 'assigned') resolve(job, ['no_partner', 'partner_cancelled']);
        return save(job);
      }),
    flag: ({ opId, jobId, reason }) =>
      once(opId, () => {
        const job = db.get(jobId);
        if (!job) return missing;
        return addFlag(job, reason) ? save(job) : { ok: true, job: copy(job) };
      }),
  };
}

/* ---------- test data ---------- */

const north = (km, from = C) => ({ lat: from.lat + km / KM_PER_DEG_LAT, lng: from.lng });

function partner(id, km, { skills = ['wash', 'breakdown', 'battery'], stock = ['35Ah', '45Ah', '65Ah'], online = true } = {}) {
  return { id, firstName: id.slice(2, 3).toUpperCase() + id.slice(3), real: false, area: 'Test', skills, home: north(km), rating: 4.5, jobsDone: 10, acceptRate: 0.8, finishRate: 0.9, batteryStock: stock, online };
}

let seq = 0;
function paidJob({ service = 'wash', location = C, details = null, state = 'paid', partner: card = null } = {}) {
  seq += 1;
  const at = new Date(clock.now()).toISOString();
  return {
    id: `job-${seq}`,
    ref: `CF-T${seq}`,
    version: 1,
    service,
    state,
    customer: { name: 'Test' },
    car: { carId: 'maruti-swift', name: 'Maruti Swift', segment: 'hatchback', fuel: 'petrol', year: 2019 },
    location: { ...location, via: 'web' },
    safety: { asked: service === 'breakdown', safe: service === 'breakdown' ? true : null },
    details: details || (service === 'wash' ? { packageId: 'wash-foam', when: 'now' } : service === 'battery' ? { spec: '35Ah' } : { jobId: 'bd-jump' }),
    options: [],
    chosenOptionId: service === 'wash' ? (details && details.packageId) || 'wash-foam' : null,
    pick: { onScreen: false, reason: null, shownAt: null, heardTries: 0, via: 'voice' },
    payment: { mode: 'full', amountPaise: 29900, status: 'paid', ref: 'DEMO' },
    dispatch: { rule: 'nearest', round: 0, wave: 0, startedAt: null, waves: [], offers: [], assignedPartnerId: null, excludedPartnerIds: [], scoreBreakdown: null },
    partner: card,
    rings: [],
    cancel: null,
    otp: { start: null },
    extras: [],
    flags: [],
    timeline: [
      { state: 'draft', at, by: 'customer' },
      { state: 'quoted', at, by: 'agent' },
      { state: 'paid', at, by: 'customer' },
    ],
    callIds: [],
    createdAt: at,
    updatedAt: at,
  };
}

let clock;
let J;
let seen;
const collect = (e) => seen.push(e);

test.beforeEach(() => {
  dispatch.stopAll();
  dispatch.detach();
  fleetSim.stopSim();
  config.odDemoSpeed = 1;
  clock = fakeClock();
  J = fakeJobs(clock);
  dispatch.useJobs(J);
  dispatch.useClock(clock);
  dispatch.usePartners(null);
  seen = [];
  events.on(collect);
});

test.afterEach(() => {
  events.off(collect);
  dispatch.stopAll();
  dispatch.detach();
  fleetSim.stopSim();
});

test.after(() => {
  config.odDemoSpeed = 1;
  dispatch.useJobs(null);
  dispatch.useClock(null);
  dispatch.usePartners(null);
});

const at = (ms) => new Date(T0 + ms).toISOString();
const states = (id) => J.get(id).timeline.map((t) => t.state);
const flagsOf = (id, reason) => J.get(id).flags.filter((f) => f.reason === reason);

/** Advance until the job is in `state`; returns how long that took (ms). */
async function until(id, state, maxMs = 60 * MIN, stepMs = 1000) {
  const from = clock.now();
  while (J.get(id).state !== state) {
    if (clock.now() - from > maxMs) assert.fail(`${id} never reached ${state}; it is ${J.get(id).state}`);
    await clock.advance(stepMs);
  }
  return clock.now() - from;
}

/* ---------- geo ---------- */

test('geo: straight-line km, ETA at 20 km/h with the 1.4 road factor, stepping toward a point', () => {
  assert.ok(Math.abs(geo.km(C, north(3)) - 3) < 1e-6);
  assert.equal(geo.etaMin(3), 13); // 3 x 1.4 / 20 h = 12.6 min, rounded up
  assert.equal(geo.etaMin(1), 5);
  assert.equal(geo.etaMin(0), 0);
  const half = geo.stepToward(north(2), C, 1);
  assert.ok(Math.abs(geo.km(half, C) - 1) < 1e-6);
  assert.deepEqual(geo.stepToward(north(0.5), C, 1), { lat: C.lat, lng: C.lng });
});

/* ---------- the waves ---------- */

test('the waves widen to 3, 6 and 10 km, asking up to 3, 5 and 10; empty waves are recorded', async () => {
  // Wave 1 has five within 3 km: it asks the 3 nearest.
  dispatch.usePartners([0.5, 1, 1.5, 2, 2.5].map((k, i) => partner(`p-a${i}`, k)));
  let job = J.put(paidJob());
  await dispatch.start(job.id);
  let d = J.get(job.id).dispatch;
  assert.equal(J.get(job.id).state, 'dispatching');
  assert.deepEqual(d.waves.map((w) => [w.n, w.radiusKm, w.asked]), [[1, 3, 3]]);
  assert.deepEqual(d.offers.map((o) => o.partnerId), ['p-a0', 'p-a1', 'p-a2']);
  dispatch.stopAll();

  // Nobody within 3 km, seven within 6 km: wave 1 is empty for 9 s, wave 2 asks 5.
  dispatch.usePartners([3.5, 4, 4.5, 5, 5.5, 5.8, 5.9].map((k, i) => partner(`p-b${i}`, k)));
  job = J.put(paidJob());
  let start = clock.now();
  await dispatch.start(job.id);
  await clock.advance(8999);
  assert.equal(J.get(job.id).dispatch.waves.length, 1, 'wave 1 lasts 9 s');
  await clock.advance(1);
  d = J.get(job.id).dispatch;
  assert.deepEqual(d.waves.map((w) => [w.n, w.radiusKm, w.asked]), [[1, 3, 0], [2, 6, 5]]);
  assert.equal(Date.parse(d.waves[0].endedAt) - start, 9000);
  assert.equal(d.offers.length, 5);
  assert.ok(d.offers.every((o) => o.wave === 2));
  dispatch.stopAll();

  // Nobody within 6 km, twelve within 10 km: two empty waves, then wave 3 asks the 10 nearest.
  dispatch.usePartners([6.5, 7, 7.2, 7.5, 7.8, 8, 8.3, 8.6, 9, 9.3, 9.6, 9.9].map((k, i) => partner(`p-c${String(i).padStart(2, '0')}`, k)));
  job = J.put(paidJob());
  start = clock.now();
  seen = [];
  await dispatch.start(job.id);
  await clock.advance(18_000);
  d = J.get(job.id).dispatch;
  assert.deepEqual(d.waves.map((w) => [w.n, w.radiusKm, w.asked]), [[1, 3, 0], [2, 6, 0], [3, 10, 10]]);
  assert.deepEqual(d.waves.map((w) => Date.parse(w.startedAt) - start), [0, 9000, 18_000]);
  assert.equal(d.offers.length, 10);
  assert.ok(!d.offers.some((o) => o.partnerId === 'p-c10' || o.partnerId === 'p-c11'), 'only the 10 nearest');
  const waveEvents = seen.filter((e) => e.type === 'dispatch.wave' && e.jobId === job.id);
  assert.deepEqual(waveEvents.map((e) => [e.data.wave.n, e.data.wave.asked]), [[1, 0], [2, 0], [3, 10]], 'every wave is published, the empty ones too');
  await clock.advance(6000);
  job = J.get(job.id);
  assert.equal(job.state, 'assigned');
  assert.equal(job.partner.id, 'p-c00');
  assert.equal(Date.parse(job.dispatch.waves[2].endedAt) - start, 24_000);
});

test('the nearest partner says yes after 6 s and the others are taken', async () => {
  dispatch.usePartners([partner('p-far', 2.5), partner('p-near', 1), partner('p-mid', 2)]);
  const { id } = J.put(paidJob());
  const t = clock.now();
  const res = await dispatch.start(id);
  assert.equal(res.ok, true);
  assert.equal(res.job.state, 'dispatching');
  assert.equal(res.job.dispatch.round, 1);
  assert.equal(res.job.dispatch.rule, 'nearest');
  await clock.advance(5999);
  assert.equal(J.get(id).state, 'dispatching');
  await clock.advance(1);
  const job = J.get(id);
  assert.equal(job.state, 'assigned');
  assert.deepEqual(job.timeline.slice(-2).map((x) => [x.state, x.by]), [['dispatching', 'system'], ['assigned', 'system']]);
  assert.equal(job.dispatch.assignedPartnerId, 'p-near');
  assert.deepEqual(job.dispatch.offers.map((o) => [o.partnerId, o.answer]), [['p-near', 'accepted'], ['p-mid', 'taken'], ['p-far', 'taken']]);
  assert.ok(job.dispatch.offers.every((o) => o.answeredAt === at(t - T0 + 6000) && o.channel === 'push'));
  const p = partner('p-near', 1);
  assert.deepEqual(job.partner, { id: 'p-near', firstName: 'Near', rating: 4.5, km: 1, etaMin: 5, etaAt: at(t - T0 + 6000 + 5 * MIN), promisedEtaAt: at(t - T0 + 6000 + 5 * MIN), lat: p.home.lat, lng: p.home.lng });
  assert.ok(seen.some((e) => e.type === 'job.assigned' && e.jobId === id && e.data.partner.id === 'p-near'));
  assert.ok(seen.some((e) => e.type === 'dispatch.answer' && e.jobId === id));
  assert.deepEqual(dispatch.running(), [], 'the run ends at assignment');
});

test('offline, no-skill, no-stock, busy and excluded partners are skipped', async () => {
  dispatch.usePartners([
    partner('p-offline', 0.5, { online: false }),
    partner('p-noskill', 0.6, { skills: ['wash'] }),
    partner('p-nostock', 0.7, { stock: ['65Ah'] }),
    partner('p-busy', 0.8),
    partner('p-excluded', 0.9),
    partner('p-ok', 2.5, { stock: ['35Ah'] }),
  ]);
  // p-busy is on its way to another job.
  J.put(paidJob({ state: 'en_route', partner: { id: 'p-busy', firstName: 'Busy', rating: 4.5, km: 1, etaMin: 5, etaAt: at(0), promisedEtaAt: at(0), lat: C.lat, lng: C.lng } }));
  const job = paidJob({ service: 'battery', details: { spec: '35Ah' } });
  job.dispatch.excludedPartnerIds = ['p-excluded'];
  const { id } = J.put(job);
  await dispatch.start(id);
  assert.deepEqual(J.get(id).dispatch.offers.map((o) => o.partnerId), ['p-ok']);
  await clock.advance(6000);
  assert.equal(J.get(id).partner.id, 'p-ok');

  // The battery size comes from the chosen option or the car when details.spec is missing.
  assert.equal(dispatch.batterySpec({ details: {}, options: [{ id: 'bat-45Ah-standard', title: 'Exide 45Ah, 3-year warranty' }], chosenOptionId: 'bat-45Ah-standard' }), '45Ah');
  assert.equal(dispatch.batterySpec({ details: {}, car: { carId: 'nope', segment: 'suv' } }), '65Ah');
});

test('no_partner after wave 3: a 65Ah battery in Electronic City, flagged', async () => {
  const { id } = J.put(paidJob({ service: 'battery', location: ECITY, details: { spec: '65Ah' } }));
  await dispatch.start(id);
  await clock.advance(26_999);
  assert.equal(J.get(id).state, 'dispatching');
  await clock.advance(1);
  const job = J.get(id);
  assert.equal(job.state, 'no_partner');
  assert.deepEqual(states(id).slice(-3), ['paid', 'dispatching', 'no_partner']);
  assert.deepEqual(job.dispatch.waves.map((w) => [w.n, w.asked, Date.parse(w.endedAt) - Date.parse(w.startedAt)]), [[1, 0, 9000], [2, 0, 9000], [3, 0, 9000]]);
  assert.deepEqual(job.dispatch.offers, []);
  assert.equal(flagsOf(id, 'no_partner').length, 1);
  assert.deepEqual(dispatch.running(), []);
});

test('keep trying runs the waves again with round + 1, at most twice, then refuses', async () => {
  const { id } = J.put(paidJob({ service: 'battery', location: ECITY, details: { spec: '65Ah' } }));
  await dispatch.start(id);
  await clock.advance(27_000);
  assert.equal(J.get(id).state, 'no_partner');

  const notYet = await dispatch.keepTrying({ opId: 'kt-early', jobId: 'nope' });
  assert.equal(notYet.error, 'not_found');

  const first = await dispatch.keepTrying({ opId: 'kt-1', jobId: id });
  assert.equal(first.ok, true);
  assert.equal(first.job.state, 'dispatching');
  assert.equal(first.job.dispatch.round, 2);
  assert.equal(first.job.dispatch.waves.length, 1, 'the waves start again from wave 1');
  assert.deepEqual(J.get(id).timeline.at(-1).by, 'customer');
  assert.deepEqual(await dispatch.keepTrying({ opId: 'kt-1', jobId: id }), first, 'the same opId returns the first result');
  const busy = await dispatch.keepTrying({ opId: 'kt-while-dispatching', jobId: id });
  assert.equal(busy.error, 'not_allowed', 'only from no_partner');
  await clock.advance(27_000);
  assert.equal(J.get(id).state, 'no_partner');
  assert.equal(flagsOf(id, 'no_partner').length, 1, 'still flagged: one open no_partner flag, not a second');

  const second = await dispatch.keepTrying({ opId: 'kt-2', jobId: id });
  assert.equal(second.job.dispatch.round, 3);
  await clock.advance(27_000);
  assert.equal(J.get(id).state, 'no_partner');

  const third = await dispatch.keepTrying({ opId: 'kt-3', jobId: id });
  assert.equal(third.ok, false);
  assert.equal(third.error, 'not_allowed');
  assert.equal(third.reason, 'keep_trying_limit', 'the same reason jobs.move gives');
  assert.deepEqual(third.allowedActions, ['cancel', 'handover']);
  assert.equal(J.get(id).state, 'no_partner');
  assert.equal(states(id).filter((s) => s === 'dispatching').length, 3);
});

test('a partner cancel: partner_cancelled with a flag, then at once a new dispatch without them', async () => {
  fleetSim.startSim();
  dispatch.usePartners([partner('p-first', 1), partner('p-second', 2)]);
  const { id } = J.put(paidJob());
  await dispatch.start(id);
  await clock.advance(6000);
  assert.equal(J.get(id).partner.id, 'p-first');
  await clock.advance(5000);
  assert.equal(J.get(id).state, 'en_route');

  seen = [];
  const res = await dispatch.partnerCancel(id);
  assert.equal(res.ok, true);
  assert.equal(res.job.state, 'dispatching');
  assert.equal(res.job.dispatch.round, 2);
  assert.deepEqual(res.job.dispatch.excludedPartnerIds, ['p-first']);
  assert.equal(res.job.partner, null, 'the card is cleared when the next dispatch starts');
  assert.deepEqual(res.job.dispatch.offers.map((o) => o.partnerId), ['p-second']);
  const cancelled = seen.find((e) => e.type === 'job.updated' && e.data.job.state === 'partner_cancelled');
  assert.equal(cancelled.data.job.partner.id, 'p-first', 'partner_cancelled still says who cancelled');
  assert.deepEqual(cancelled.data.job.timeline.at(-1).by, 'partner');
  assert.equal(flagsOf(id, 'partner_cancelled').length, 1);
  assert.deepEqual(states(id).slice(-3), ['en_route', 'partner_cancelled', 'dispatching']);

  await clock.advance(6000);
  assert.equal(J.get(id).state, 'assigned');
  assert.equal(J.get(id).partner.id, 'p-second');
  await clock.advance(5000);
  assert.equal(J.get(id).state, 'en_route', 'the new partner is simulated');
  assert.deepEqual(fleetSim.simulated(), [id]);

  const again = await dispatch.partnerCancel('nope');
  assert.equal(again.error, 'not_found');
  const done = J.put(paidJob());
  assert.equal((await dispatch.partnerCancel(done.id)).error, 'not_allowed', 'only while assigned or on the way');
});

test('late is flagged once, when etaAt is 10+ minutes past promisedEtaAt', async () => {
  fleetSim.startSim();
  dispatch.usePartners([partner('p-ravi', 2)]);
  const { id } = J.put(paidJob());
  await dispatch.start(id);
  await clock.advance(6000);
  const promised = J.get(id).partner.promisedEtaAt;
  assert.equal(J.get(id).partner.etaMin, 9);
  await clock.advance(5000);
  assert.equal(J.get(id).state, 'en_route');

  const five = await dispatch.delay(id, 5);
  assert.equal(five.ok, true);
  assert.ok(Date.parse(J.get(id).partner.etaAt) - Date.parse(promised) < 10 * MIN);
  assert.equal(flagsOf(id, 'late').length, 0, '5 minutes is not late');

  await dispatch.delay(id, 6);
  let job = J.get(id);
  assert.ok(Date.parse(job.partner.etaAt) - Date.parse(promised) >= 10 * MIN);
  assert.equal(job.partner.promisedEtaAt, promised, 'the promise never changes');
  assert.equal(flagsOf(id, 'late').length, 1);
  assert.ok(seen.some((e) => e.type === 'job.flagged' && e.jobId === id && e.data.reason === 'late'));

  // Held back: the partner doesn't move while the hold lasts.
  const km = job.partner.km;
  await clock.advance(30_000);
  job = J.get(id);
  assert.equal(job.partner.km, km);
  await dispatch.delay(id, 15);
  await clock.advance(30_000);
  assert.equal(flagsOf(id, 'late').length, 1, 'flagged once');

  // The default is 15 minutes; arrived jobs can't be delayed.
  await until(id, 'arrived', 60 * MIN);
  assert.equal(flagsOf(id, 'late').length, 1);
  assert.equal((await dispatch.delay(id)).error, 'not_allowed');
});

test('demo speed divides the waits, but a wave is never shorter than 3 s', async () => {
  dispatch.usePartners([partner('p-ring2', 4)]);
  // Speed 1: an empty wave of 9 s, then the yes after 6 s.
  let { id } = J.put(paidJob({ service: 'breakdown' }));
  let t = clock.now();
  await dispatch.start(id);
  assert.equal(await until(id, 'assigned', MIN, 500), 15_000);
  dispatch.stopAll();
  J.put({ ...J.get(id), state: 'completed' }); // free the partner again

  config.odDemoSpeed = 6;
  fleetSim.startSim();
  ({ id } = J.put(paidJob({ service: 'breakdown' })));
  t = clock.now();
  await dispatch.start(id);
  assert.equal(await until(id, 'assigned', MIN, 500), 6000, '9/6 and 6/6 s are raised to 3 s each');
  const w = J.get(id).dispatch.waves;
  assert.deepEqual(w.map((x) => Date.parse(x.endedAt) - Date.parse(x.startedAt)), [3000, 3000]);
  assert.equal(Date.parse(w[0].startedAt), t);

  // The simulated partner: en_route after 5/6 s (shown for at least 1 s), and the work at most 2 minutes.
  assert.equal(await until(id, 'en_route', MIN, 250), 1000);
  const travel = await until(id, 'arrived', 10 * MIN);
  assert.ok(travel < (17 * MIN) / 6 + 5000, `4 km at 6x speed: ${travel} ms`);
  await until(id, 'started', MIN, 250);
  const work = await until(id, 'completed', 10 * MIN);
  assert.equal(work, 2 * MIN, '20 minutes / 6, capped at 2 minutes');
  assert.equal(fleetSim.workMs({ service: 'wash', details: { packageId: 'wash-foam' } }), 2 * MIN);
  config.odDemoSpeed = 1;
  assert.equal(fleetSim.workMs({ service: 'wash', details: { packageId: 'wash-full' } }), 60 * MIN);
});

test('a simulated partner goes from assigned to completed', async () => {
  fleetSim.startSim();
  dispatch.usePartners([partner('p-sim', 1.5)]);
  const { id } = J.put(paidJob({ details: { packageId: 'wash-foam', when: 'now' } }));
  await dispatch.start(id);
  await until(id, 'assigned', MIN);
  assert.equal(J.get(id).partner.etaMin, 7);
  assert.equal(await until(id, 'en_route', MIN, 500), 5000);

  const kms = [];
  const etas = [];
  while (J.get(id).state === 'en_route') {
    await clock.advance(2000);
    const p = J.get(id).partner;
    kms.push(p.km);
    etas.push(p.etaMin);
    assert.ok(kms.length < 400, 'arrives');
  }
  for (let i = 1; i < kms.length; i++) assert.ok(kms[i] <= kms[i - 1] && etas[i] <= etas[i - 1], 'closer every 2 s');
  assert.ok(seen.some((e) => e.type === 'partner.moved' && e.jobId === id));
  const travelled = kms.length * 2000;
  assert.ok(Math.abs(travelled - 6.3 * MIN) <= 4000, `1.5 km at 20 km/h road speed: ${travelled} ms`);

  let job = J.get(id);
  assert.equal(job.state, 'arrived');
  assert.deepEqual([job.partner.km, job.partner.etaMin, job.partner.lat, job.partner.lng], [0, 0, C.lat, C.lng]);
  assert.equal(await until(id, 'started', MIN, 500), 10_000);
  assert.equal(await until(id, 'completed', 2 * 60 * MIN, 60_000), 30 * MIN, 'the foam wash takes 30 minutes');
  job = J.get(id);
  assert.deepEqual(job.timeline.slice(-6).map((x) => [x.state, x.by]), [
    ['dispatching', 'system'],
    ['assigned', 'system'],
    ['en_route', 'partner'],
    ['arrived', 'partner'],
    ['started', 'partner'],
    ['completed', 'partner'],
  ]);
  assert.deepEqual(job.flags, [], 'on time: not late');
  assert.deepEqual(fleetSim.simulated(), []);
});

test('attach() starts dispatch when a job is paid, once per job and round; detach() stops listening', async () => {
  dispatch.usePartners([partner('p-near', 1)]);
  dispatch.attach();
  const { id } = J.put(paidJob());
  await flush();
  assert.equal(J.get(id).state, 'dispatching');
  J.republish(id); // the same paid event again changes nothing
  const again = await dispatch.start(id);
  assert.equal(again.ok, true);
  await flush();
  assert.equal(states(id).filter((s) => s === 'dispatching').length, 1);
  await clock.advance(6000);
  assert.equal(J.get(id).state, 'assigned');

  dispatch.detach();
  const other = J.put(paidJob());
  await flush();
  assert.equal(J.get(other.id).state, 'paid');
  assert.equal((await dispatch.start('nope')).error, 'not_found');
});

test('a job already dispatching with no run (a restart, or moved there by someone else) is taken over', async () => {
  dispatch.usePartners([partner('p-near', 1)]);
  const { id } = J.put(paidJob({ state: 'dispatching' })); // round 0, no waves yet
  const res = await dispatch.start(id);
  assert.equal(res.ok, true);
  assert.equal(J.get(id).dispatch.round, 1);
  assert.deepEqual(J.get(id).dispatch.waves.map((w) => w.asked), [1]);
  await clock.advance(6000);
  assert.equal(J.get(id).state, 'assigned');
  assert.equal(J.get(id).partner.id, 'p-near');
});

/* ---------- routes ---------- */

const { matcher, STATUS_OF } = require('../server/ondemand/routes');
const routes = require('../server/ondemand/dispatch.routes');

async function call(method, pathname, body = {}) {
  let out = null;
  const m = matcher(pathname);
  const ctx = {
    method,
    pathname,
    match: (want, pattern) => (want === method ? m(pattern) : null),
    body: async () => body,
    send: (status, b) => (out = { status, body: b }),
    reply: (r) => (out = { status: r.ok === false ? STATUS_OF[r.error] || 409 : 200, body: r }),
    limit() {},
    stream() {},
    notBuilt: (workstream) => (out = { status: 501, body: { ok: false, error: 'not_built', workstream } }),
  };
  const handled = await routes.handle(ctx);
  return handled ? out : null;
}

test('routes: partners, the dev triggers only with dev tools on, later routes answer 501 for W2', async () => {
  const devTools = config.odDevTools;
  try {
    assert.equal((await call('GET', '/api/od/partners')).body.partners.length, 25);
    assert.equal((await call('POST', '/api/od/offers/o1/answer')).body.workstream, 'W2');
    assert.equal((await call('POST', '/api/od/partner/p-ravi/online')).status, 501);
    assert.equal((await call('POST', '/api/od/desk/jobs/j1/assign')).body.workstream, 'W2');
    assert.equal(await call('GET', '/api/od/nothing'), null);

    config.odDevTools = false;
    assert.equal((await call('POST', '/api/od/dev/jobs/x/late', { minutes: 15 })).status, 404);
    assert.equal((await call('POST', '/api/od/dev/jobs/x/partner-cancel')).status, 404);

    config.odDevTools = true;
    fleetSim.startSim();
    dispatch.usePartners([partner('p-one', 1), partner('p-two', 1.5)]);
    const { id } = J.put(paidJob());
    await dispatch.start(id);
    await clock.advance(11_000);
    assert.equal(J.get(id).state, 'en_route');
    const late = await call('POST', `/api/od/dev/jobs/${id}/late`, {});
    assert.equal(late.status, 200);
    assert.equal(late.body.heldMin, 15, 'default 15 minutes');
    assert.equal(flagsOf(id, 'late').length, 1);
    const pc = await call('POST', `/api/od/dev/jobs/${id}/partner-cancel`);
    assert.equal(pc.status, 200);
    assert.equal(pc.body.job.state, 'dispatching');
    assert.deepEqual(pc.body.job.dispatch.excludedPartnerIds, ['p-one']);
    assert.equal((await call('POST', '/api/od/dev/jobs/nope/partner-cancel')).status, 404);
    assert.equal((await call('POST', `/api/od/dev/jobs/${id}/partner-cancel`)).status, 409, 'nobody to cancel while dispatching');
  } finally {
    config.odDevTools = devTools;
  }
});
