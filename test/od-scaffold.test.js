'use strict';

// W0: the on-demand scaffold (docs/ondemand/PLAN.md). The routes answer, the
// data and fixtures match contracts/ondemand.md, the pages are served, and
// live events reach the right streams.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
require('./helpers');
const { start, server } = require('../server/index');
const events = require('../server/ondemand/events');
const fixtures = require('../server/ondemand/fixtures');
const { matcher } = require('../server/ondemand/routes');
const services = require('../server/data/services.json');
const { partners } = require('../server/data/partners.json');
const { catalogue } = require('../server/pricing');

let base;
test.before(async () => {
  const s = await start(0);
  base = `http://127.0.0.1:${s.address().port}`;
});
test.after(() => server.close());

const STAFF = { 'x-staff-pass': 'test-pass' };
async function get(path, headers = {}) {
  const res = await fetch(base + path, { headers });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, type, body: type.includes('json') ? await res.json() : await res.text() };
}

/** Open a live stream and collect events until `count` arrive. */
function listen(path, count) {
  return new Promise((resolve, reject) => {
    const got = [];
    const req = http.get(base + path, (res) => {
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
    req.ready = new Promise((r) => req.on('response', r));
    listen.last = req;
  });
}

test('services.json: every price is whole paise, every car and segment exists', () => {
  const cars = new Map([...catalogue.cars, ...catalogue.moreCars].map((c) => [c.id, c]));
  for (const pk of services.services.wash.packages) for (const seg of ['hatchback', 'sedan', 'suv']) assert.ok(Number.isInteger(pk.price[seg]), `${pk.id} ${seg}`);
  for (const j of services.services.breakdown.jobs) assert.ok(j.price === null || Number.isInteger(j.price), j.id);
  const b = services.services.battery;
  for (const key of Object.keys(b.fitment)) assert.ok(cars.has(key.split('|')[0]), `fitment car ${key}`);
  for (const spec of [...Object.values(b.fitment), ...Object.values(b.segmentSpec)]) assert.ok(b.specs[spec], `spec ${spec}`);
  for (const [code, q] of Object.entries(services.qr)) assert.ok(cars.has(q.carId), `qr ${code}`);
});

test('partners.json: 25 in Bengaluru, exactly one real, battery partners carry stock', () => {
  assert.equal(partners.length, 25);
  assert.equal(partners.filter((p) => p.real).length, 1);
  assert.equal(new Set(partners.map((p) => p.id)).size, partners.length);
  for (const p of partners) {
    assert.ok(p.home.lat > 12.8 && p.home.lat < 13.15 && p.home.lng > 77.45 && p.home.lng < 77.8, p.id);
    if (p.skills.includes('battery')) assert.ok(p.batteryStock.length > 0, p.id);
  }
});

test('fixtures: one per state, valid options, states from the contract', () => {
  const STATES = ['draft', 'quoted', 'paid', 'dispatching', 'assigned', 'en_route', 'arrived', 'started', 'extra_pending', 'completed', 'rated', 'no_partner', 'cancelled', 'refunded', 'partner_cancelled'];
  const seen = new Set(fixtures.all().map((j) => j.state));
  for (const s of STATES) assert.ok(seen.has(s), `a fixture in state ${s}`);
  for (const j of fixtures.all()) {
    assert.ok(STATES.includes(j.state), `${j.id} state ${j.state}`);
    assert.ok(['wash', 'breakdown', 'battery'].includes(j.service));
    assert.equal(j.timeline.at(-1).state, j.state, `${j.id} timeline ends in its state`);
    for (const o of j.options) assert.ok(Number.isInteger(o.payNowPaise), `${j.id} ${o.id}`);
    if (j.state === 'quoted') assert.ok([1, 3].includes(j.options.length));
  }
  assert.equal(fixtures.get('battery-quoted').options.length, 3);
  for (const o of fixtures.get('battery-quoted').options) assert.ok(o.brand && Number.isInteger(o.warrantyYears) && o.title.includes(o.brand), `battery option ${o.id} names its brand`);
  assert.equal(fixtures.get('quoted').pick.onScreen, false, 'options are read out on the call by default');
  assert.equal(fixtures.get('quoted-onscreen').pick.onScreen, true, 'the screen fallback has its own fixture');
  for (const j of fixtures.all()) assert.ok(j.pick && typeof j.pick.onScreen === 'boolean', `${j.id} has pick`);
  assert.equal(fixtures.get('breakdown-quoted').options.length, 1);
  assert.equal(fixtures.get('breakdown-quoted').options[0].payNowPaise, services.visitFeePaise);
});

test('the route matcher reads :params and refuses other shapes', () => {
  const m = matcher('/api/od/jobs/abc%20d/pay');
  assert.deepEqual(m('/api/od/jobs/:id/pay'), { id: 'abc d' });
  assert.equal(m('/api/od/jobs/:id'), null);
  assert.equal(matcher('/api/od/jobs//pay')('/api/od/jobs/:id/pay'), null);
});

test('stub routes: services, QR, fixtures, partners; commands answer 501 not_built', async () => {
  assert.equal((await get('/api/od/services')).body.version, 1);
  const q = await get('/api/od/q/cf-demo1');
  assert.equal(q.status, 200);
  assert.deepEqual(q.body.car, { carId: 'maruti-swift', name: 'Maruti Swift', segment: 'hatchback', fuel: 'petrol', year: 2019 });
  assert.equal((await get('/api/od/q/NOPE')).status, 404);
  assert.equal((await get('/api/od/jobs/fx-assigned')).body.job.state, 'assigned');
  assert.equal((await get('/api/od/fixtures/nope')).status, 404);
  assert.equal((await get('/api/od/partners')).body.partners.length, 25);
  const pay = await fetch(`${base}/api/od/jobs/x/pay`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
  assert.equal(pay.status, 501);
  assert.equal((await pay.json()).workstream, 'W1');
  const answer = await fetch(`${base}/api/od/offers/o1/answer`, { method: 'POST', body: '{}' });
  assert.equal((await answer.json()).workstream, 'W2');
  assert.equal((await get('/api/od/nothing')).status, 404);
});

test('desk routes need staff', async () => {
  assert.equal((await get('/api/od/desk/jobs')).status, 401);
  const r = await get('/api/od/desk/jobs?state=no_partner', STAFF);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.jobs.map((j) => j.id), ['fx-no_partner']);
  assert.equal((await get('/api/od/desk/metrics', STAFF)).body.workstream, 'W6');
});

test('pages: /go, /go/<code> and /partner are served; the desk loads the On demand page', async () => {
  for (const p of ['/go', '/go/CF-DEMO1', '/partner']) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
    assert.match(r.type, /text\/html/);
  }
  assert.match((await get('/go/CF-DEMO1')).body, /src="\/go\.js"/);
  assert.equal((await get('/go.js')).status, 200);
  assert.equal((await get('/desk/ondemand.js')).status, 200);
  assert.match((await get('/desk.js')).body, /desk\/ondemand\.js/);
});

test('live events: a customer gets their job only; a partner gets their offers; events are saved', async () => {
  const customer = listen('/api/od/jobs/job-a/stream', 1);
  const custReq = listen.last;
  const partner = listen('/api/od/partner/p-ravi/stream', 1);
  const partReq = listen.last;
  await Promise.all([custReq.ready, partReq.ready]);
  events.publish({ type: 'offer.new', jobId: 'job-a', partnerIds: ['p-ravi'], data: { offerId: 'o1' } }); // not for the customer
  events.publish({ type: 'job.updated', jobId: 'job-b', data: {} }); // another job
  events.publish({ type: 'job.updated', jobId: 'job-a', data: { job: { id: 'job-a' } } });
  const [c] = await customer;
  const [p] = await partner;
  assert.equal(c.type, 'job.updated');
  assert.equal(c.jobId, 'job-a');
  assert.equal(p.type, 'offer.new');
  assert.ok(events.history({ jobId: 'job-a' }).length >= 2);
  assert.throws(() => events.publish({ type: 'job.exploded' }), /Unknown/);
});

test('dev replay plays fixtures to the stream', async () => {
  const got = listen('/api/od/jobs/demo-1/stream', 2);
  await listen.last.ready;
  const r = await fetch(`${base}/api/od/dev/replay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jobId: 'demo-1', fixtures: ['paid', 'assigned'], everyMs: 200 }) });
  assert.equal(r.status, 200);
  const list = await got;
  assert.deepEqual(list.map((e) => e.data.job.state), ['paid', 'assigned']);
  assert.ok(list.every((e) => e.data.job.id === 'demo-1'));
});

test('voice sessions carry mode ondemand and the job id (W3 picks the agent from them)', async () => {
  const token = require('../server/voice/token');
  const post = (body) => fetch(`${base}/api/voice/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const r = await post({ lang: 'en', mode: 'ondemand', jobId: 'job-1' });
  assert.equal(r.status, 200);
  const claims = token.verify((await r.json()).token);
  assert.equal(claims.mode, 'ondemand');
  assert.equal(claims.jobId, 'job-1');
  assert.equal((await post({ lang: 'en', mode: 'ondemand' })).status, 400);
  const plain = token.verify((await (await post({ lang: 'en' })).json()).token);
  assert.equal(plain.mode, undefined);
});
