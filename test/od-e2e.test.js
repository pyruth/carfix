'use strict';

// W7: the on-demand parts together on a real server (docs/ondemand/PLAN.md):
// book a wash over HTTP, pay, and watch dispatch, the simulated partner,
// CarFix's rings and the desk, with the demo speed at 6.

process.env.CARFIX_OD_DEMO_SPEED = '6';
process.env.CARFIX_OD_DEV_TOOLS = 'on';

const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers');
const { start, server } = require('../server/index');

let base;
test.before(async () => {
  const s = await start(0);
  base = `http://127.0.0.1:${s.address().port}`;
});
test.after(() => server.close());

const STAFF = { 'x-staff-pass': 'test-pass' };
let n = 0;
const opId = () => `e2e-${Date.now()}-${++n}`;

async function post(path, body = {}) {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ opId: opId(), ...body }) });
  return { status: res.status, body: await res.json() };
}
const getJob = async (id) => (await (await fetch(`${base}/api/od/jobs/${id}`)).json()).job;

/** Poll the job until the test passes, or fail after `ms`. */
async function waitFor(id, ok, what, ms = 15_000) {
  const until = Date.now() + ms;
  let job;
  while (Date.now() < until) {
    job = await getJob(id);
    if (job && ok(job)) return job;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.fail(`timed out waiting for ${what}; last state ${job && job.state}`);
}

const HOME = { lat: 12.9345, lng: 77.6268, accuracyM: 18, address: '4th Cross, 6th Block, Koramangala', via: 'web' };

test('a paid wash: nearest partner, rings at worry moments, a new partner after a cancel, all on the desk', async () => {
  const created = await post('/api/od/jobs', { qr: 'CF-DEMO1', service: 'wash', location: HOME });
  assert.equal(created.body.ok, true, JSON.stringify(created.body));
  const id = created.body.job.id;
  assert.equal(created.body.job.car.carId, 'maruti-swift');

  const quoted = await post(`/api/od/jobs/${id}/quote`, {});
  assert.equal(quoted.body.job.state, 'quoted');
  assert.equal(quoted.body.job.options.length, 3);
  const chosen = await post(`/api/od/jobs/${id}/choose`, { optionId: 'wash-full', via: 'screen' });
  assert.equal(chosen.body.job.chosenOptionId, 'wash-full');

  const failed = await post(`/api/od/jobs/${id}/pay`, { result: 'fail' });
  assert.equal(failed.body.job.payment.status, 'failed');
  const paid = await post(`/api/od/jobs/${id}/pay`, { result: 'success' });
  assert.equal(paid.body.job.state, 'paid');

  // Dispatch starts by itself; the nearest free wash partner gets it.
  const assigned = await waitFor(id, (j) => j.partner && ['assigned', 'en_route'].includes(j.state), 'assigned');
  assert.equal(assigned.partner.id, 'p-ravi', 'Ravi is the nearest');
  assert.ok(assigned.dispatch.waves.length >= 1 && assigned.dispatch.waves[0].radiusKm === 3);
  assert.ok(assigned.partner.etaAt && assigned.partner.promisedEtaAt);

  // Nobody is on a call, so CarFix rings with the news.
  const ringing = await waitFor(id, (j) => j.rings.some((r) => r.reasons.includes('assigned') && r.state === 'ringing'), 'the assigned ring');
  const ring = ringing.rings.find((r) => r.state === 'ringing');
  const declined = await post(`/api/od/jobs/${id}/rings/${ring.id}/decline`);
  assert.equal(declined.body.ok, true);

  // Running late (demo trigger): flagged and rung.
  await waitFor(id, (j) => j.state === 'en_route', 'en_route');
  const late = await post(`/api/od/dev/jobs/${id}/late`, { minutes: 15 });
  assert.equal(late.body.ok, true, JSON.stringify(late.body));
  await waitFor(id, (j) => j.flags.some((f) => f.reason === 'late') && j.rings.some((r) => r.reasons.includes('late')), 'the late flag and ring');

  // The partner cancels: back to dispatching without Ravi, then someone else.
  const cancel = await post(`/api/od/dev/jobs/${id}/partner-cancel`);
  assert.equal(cancel.body.ok, true, JSON.stringify(cancel.body));
  const again = await waitFor(id, (j) => j.partner && j.partner.id !== 'p-ravi' && ['assigned', 'en_route'].includes(j.state), 'a new partner');
  assert.ok(again.dispatch.excludedPartnerIds.includes('p-ravi'));
  assert.ok(again.timeline.some((t) => t.state === 'partner_cancelled'));

  // The desk sees the job, and the voice learning page has calls to show.
  const desk = await (await fetch(`${base}/api/od/desk/jobs`, { headers: STAFF })).json();
  assert.ok(desk.jobs.some((j) => j.id === id));
  const calls = await (await fetch(`${base}/api/od/desk/calls?sort=worst&range=all`, { headers: STAFF })).json();
  assert.ok(calls.calls.length > 0);
});
