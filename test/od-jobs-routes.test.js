'use strict';

// W1: the customer's job routes end to end (contracts/ondemand.md section 6):
// create from a QR, quote, choose, the screen backup, pay, the live stream,
// ring answer and decline, typed failures, and the fixtures still served.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
require('./helpers');
const { start, server } = require('../server/index');
const jobs = require('../server/ondemand/jobs');

let base;
test.before(async () => {
  const s = await start(0);
  base = `http://127.0.0.1:${s.address().port}`;
});
test.after(() => server.close());
test.beforeEach(() => jobs.reset());

const KORAMANGALA = { lat: 12.9345, lng: 77.6268, address: '6th Block, Koramangala', via: 'web' };
let n = 0;
const op = () => `http-op-${++n}`;

async function call(method, path, body) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

/** Open the customer's stream and collect job.updated events until `count` arrive. */
function listen(jobId, count) {
  let ready;
  const opened = new Promise((r) => (ready = r));
  const done = new Promise((resolve, reject) => {
    const got = [];
    const req = http.get(`${base}/api/od/jobs/${jobId}/stream`, (res) => {
      ready();
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = block.split('\n').find((l) => l.startsWith('data: '));
          if (data) got.push(JSON.parse(data.slice(6)));
          if (got.length >= count) {
            req.destroy();
            resolve(got);
          }
        }
      });
    });
    req.on('error', (err) => (err.code === 'ECONNRESET' ? null : reject(err)));
  });
  return { opened, done };
}

test('a wash from the QR to paid, over HTTP, with the live stream', async () => {
  let r = await call('POST', '/api/od/jobs', { opId: op(), service: 'wash', qr: 'CF-DEMO1', location: KORAMANGALA });
  assert.equal(r.status, 200);
  const job = r.body.job;
  assert.deepEqual(job.car, { carId: 'maruti-swift', name: 'Maruti Swift', segment: 'hatchback', fuel: 'petrol', year: 2019 });
  assert.equal(job.customer.name, 'Demo customer');
  assert.equal((await call('GET', `/api/od/jobs/${job.id}`)).body.job.version, 1);

  const stream = listen(job.id, 4);
  await stream.opened;

  r = await call('PATCH', `/api/od/jobs/${job.id}`, { opId: op(), expectedVersion: 1, details: { when: 'now' } });
  assert.equal(r.body.job.version, 2);
  r = await call('PATCH', `/api/od/jobs/${job.id}`, { opId: op(), expectedVersion: 1, details: { when: 'later' } });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'stale_version');
  assert.deepEqual(r.body.current, { version: 2 });

  r = await call('POST', `/api/od/jobs/${job.id}/quote`, { opId: op(), expectedVersion: 2 });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.job.options.map((o) => o.payNowPaise), [29900, 49900, 129900]);

  r = await call('POST', `/api/od/jobs/${job.id}/show-options`, { opId: op(), reason: 'call_dropped' });
  assert.equal(r.body.job.pick.onScreen, true);

  r = await call('POST', `/api/od/jobs/${job.id}/choose`, { opId: op(), optionId: 'wash-full', via: 'screen' });
  assert.equal(r.body.job.pick.via, 'screen');

  r = await call('POST', `/api/od/jobs/${job.id}/pay`, { opId: op(), result: 'success' });
  assert.equal(r.status, 200);
  assert.equal(r.body.job.state, 'paid');
  assert.equal(r.body.job.payment.amountPaise, 49900);

  const seen = await stream.done;
  assert.deepEqual(seen.map((e) => [e.type, e.data.job.version]), [['job.updated', 2], ['job.updated', 3], ['job.updated', 4], ['job.updated', 5]]);

  r = await call('POST', `/api/od/jobs/${job.id}/pay`, { opId: op(), result: 'success' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'not_allowed');
  assert.ok(Array.isArray(r.body.allowedActions));
});

test('ring answer and decline over HTTP', async () => {
  const job = (await call('POST', '/api/od/jobs', { opId: op(), service: 'wash', qr: 'CF-DEMO1', location: KORAMANGALA })).body.job;
  jobs.ring({ opId: op(), jobId: job.id, reason: 'no_partner' });
  let r = await call('POST', `/api/od/jobs/${job.id}/rings/rg-1/answer`, { opId: op() });
  assert.equal(r.status, 200);
  assert.equal(r.body.job.rings[0].state, 'answered');
  r = await call('POST', `/api/od/jobs/${job.id}/rings/rg-1/decline`, { opId: op() });
  assert.equal(r.status, 409, 'only while ringing');
  jobs.ring({ opId: op(), jobId: job.id, reason: 'no_partner' });
  r = await call('POST', `/api/od/jobs/${job.id}/rings/rg-2/decline`, { opId: op() });
  assert.equal(r.body.job.rings[1].state, 'declined');
  assert.equal((await call('POST', `/api/od/jobs/${job.id}/rings/rg-7/answer`, { opId: op() })).status, 404);
});

test('typed failures, out of area, the fixtures, and the routes for later', async () => {
  assert.deepEqual((await call('POST', '/api/od/jobs', { service: 'wash' })).body.fields, ['opId']);
  assert.equal((await call('POST', '/api/od/jobs', { opId: op(), qr: 'NOPE' })).status, 404);
  assert.equal((await call('POST', '/api/od/jobs', { opId: op(), service: 'ac' })).status, 400);
  assert.equal((await call('GET', '/api/od/jobs/job-nope')).status, 404);
  assert.equal((await call('POST', '/api/od/jobs/job-nope/pay', { opId: op(), result: 'success' })).status, 404);
  const far = (await call('POST', '/api/od/jobs', { opId: op(), service: 'wash', qr: 'CF-DEMO1', location: { lat: 12.2958, lng: 76.6394 } })).body.job;
  const q = await call('POST', `/api/od/jobs/${far.id}/quote`, { opId: op() });
  assert.equal(q.status, 409);
  assert.equal(q.body.reason, 'out_of_area');
  assert.ok(q.body.job.flags.some((f) => f.reason === 'out_of_area'));
  // W0 behaviour stays: fixtures by id, services, QR.
  assert.equal((await call('GET', '/api/od/jobs/fx-battery-quoted')).body.job.options.length, 3);
  assert.equal((await call('GET', '/api/od/q/cf-demo2')).body.car.carId, 'hyundai-creta');
  assert.equal((await call('GET', '/api/od/services')).body.version, 1);
  const later = await call('POST', `/api/od/jobs/${far.id}/cancel`, { opId: op() });
  assert.equal(later.status, 501);
  assert.equal(later.body.workstream, 'later');
  assert.equal((await call('POST', '/api/od/desk/jobs/x/refund', {})).status, 501);
  assert.equal((await call('POST', `/api/od/jobs/${far.id}/teleport`, { opId: op() })).status, 404);
});
