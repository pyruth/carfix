'use strict';
// Scratch only: W2 against W1's real jobs.js (od/jobs cc229e0).
process.env.DATABASE_FILE = ':memory:'; process.env.SUPABASE_URL = '';
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../server/config');
const store = require('../server/ondemand/store');
store.useDatabase(':memory:');
const events = require('../server/ondemand/events');
const jobs = require('../server/ondemand/jobs');
const payment = require('../server/ondemand/payment');
const dispatch = require('../server/ondemand/dispatch');
const sim = require('../server/ondemand/fleet-sim');

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
function fakeClock(start = Date.parse('2026-12-13T05:00:00Z')) {
  let now = start, seq = 0; const timers = new Map();
  return { now: () => now,
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { id, at: now + Math.max(0, ms | 0), fn }); return { id, unref() {} }; },
    clearTimeout(h) { if (h) timers.delete(h.id); },
    async advance(ms) { const end = now + ms; await flush(); for (;;) { let nx = null; for (const t of timers.values()) if (t.at <= end && (!nx || t.at < nx.at || (t.at === nx.at && t.id < nx.id))) nx = t; if (!nx) break; timers.delete(nx.id); now = nx.at; nx.fn(); await flush(); } now = end; await flush(); } };
}
let n = 0; const op = () => `it-${++n}`;
let clock;
test.beforeEach(() => { jobs.reset(); clock = fakeClock(); jobs.setClock(() => new Date(clock.now())); dispatch.useClock(clock); dispatch.attach(); sim.startSim(); config.odDemoSpeed = 1; });
test.afterEach(() => { dispatch.stopAll(); dispatch.detach(); sim.stopSim(); });
async function until(id, state, max = 3600_000) { const t = clock.now(); while (jobs.get(id).state !== state) { if (clock.now() - t > max) assert.fail(`${id} stuck in ${jobs.get(id).state}, wanted ${state}`); await clock.advance(1000); } return clock.now() - t; }
function paid(service, qr, location, pickIndex = 0) {
  const c = jobs.create({ opId: op(), service, qr, location: { ...location, via: 'web' } }); assert.ok(c.ok, JSON.stringify(c));
  const q = jobs.quote({ opId: op(), jobId: c.job.id }); assert.ok(q.ok, JSON.stringify(q));
  assert.ok(jobs.choose({ opId: op(), jobId: c.job.id, optionId: q.job.options[pickIndex].id, via: 'voice' }).ok);
  const p = payment.pay({ opId: op(), jobId: c.job.id, result: 'success' }); assert.ok(p.ok, JSON.stringify(p));
  return c.job.id;
}
const KORAMANGALA = { lat: 12.9345, lng: 77.6268 };
const ECITY = { lat: 12.8452, lng: 77.6602 };

test('real jobs.js: pay -> dispatch -> assigned -> late -> partner cancel -> another partner -> completed', async () => {
  const id = paid('wash', 'CF-DEMO1', KORAMANGALA);
  await flush();
  assert.equal(jobs.get(id).state, 'dispatching');
  assert.equal(jobs.get(id).dispatch.round, 1);
  await until(id, 'assigned');
  let j = jobs.get(id);
  assert.equal(j.partner.id, 'p-ravi'); assert.ok(j.partner.promisedEtaAt && j.partner.etaMin >= 1);
  assert.ok(j.dispatch.offers.find((o) => o.partnerId === 'p-ravi').answer === 'accepted');
  await until(id, 'en_route');
  const d = await dispatch.delay(id, 15); assert.ok(d.ok, JSON.stringify(d));
  assert.equal(jobs.get(id).flags.filter((f) => f.reason === 'late').length, 1);
  const pc = await dispatch.partnerCancel(id); assert.ok(pc.ok, JSON.stringify(pc));
  j = jobs.get(id);
  assert.equal(j.state, 'dispatching'); assert.equal(j.dispatch.round, 2); assert.equal(j.partner, null);
  assert.deepEqual(j.dispatch.excludedPartnerIds, ['p-ravi']);
  assert.equal(j.flags.filter((f) => f.reason === 'partner_cancelled').length, 1);
  assert.deepEqual(j.timeline.slice(-3).map((t) => t.state), ['en_route', 'partner_cancelled', 'dispatching']);
  await until(id, 'assigned');
  assert.notEqual(jobs.get(id).partner.id, 'p-ravi');
  await until(id, 'completed', 4 * 3600_000);
  console.log('# timeline:', jobs.get(id).timeline.map((t) => `${t.state}/${t.by}`).join(' > '));
});

test('real jobs.js: 65Ah battery in Electronic City -> no_partner, keep trying twice, third refused', async () => {
  const id = paid('battery', 'CF-DEMO2', ECITY, 1);
  await flush();
  console.log('# battery spec:', dispatch.batterySpec(jobs.get(id)), 'details:', JSON.stringify(jobs.get(id).details));
  assert.equal(await until(id, 'no_partner'), 27_000);
  assert.equal(jobs.get(id).flags.filter((f) => f.reason === 'no_partner').length, 1);
  for (const round of [2, 3]) {
    const k = await dispatch.keepTrying({ opId: op(), jobId: id }); assert.ok(k.ok, JSON.stringify(k));
    assert.equal(k.job.dispatch.round, round);
    await until(id, 'no_partner');
  }
  const third = await dispatch.keepTrying({ opId: op(), jobId: id });
  assert.equal(third.error, 'not_allowed'); assert.equal(third.reason, 'keep_trying_limit');
  // jobs.move refuses it too, with the same reason
  const direct = jobs.move({ opId: op(), jobId: id, to: 'dispatching', by: 'customer' });
  assert.equal(direct.reason, 'keep_trying_limit');
});

test('real jobs.js: customer cancel while dispatching stops the waves', async () => {
  const id = paid('wash', 'CF-DEMO1', ECITY);
  await flush();
  const c = jobs.cancel({ opId: op(), jobId: id, reason: 'changed_mind' }); assert.ok(c.ok, JSON.stringify(c));
  await clock.advance(60_000);
  assert.ok(['cancelled', 'refunded'].includes(jobs.get(id).state));
  assert.deepEqual(dispatch.running(), []);
});
