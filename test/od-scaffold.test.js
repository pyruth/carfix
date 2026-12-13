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

// Straight-line km (contract section 4).
function km(a, b) {
  const r = (d) => (d * Math.PI) / 180;
  const s = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(s));
}

test('fixtures follow the voice-first rules: nearest partner, waves as rings, no OTP, rings for updates', () => {
  const RADIUS = { 1: 3, 2: 6, 3: 10 };
  for (const j of fixtures.all()) {
    assert.equal(j.otp.start, null, `${j.id}: no OTP in this prototype`);
    assert.ok(Array.isArray(j.rings) && Array.isArray(j.callIds) && Array.isArray(j.dispatch.waves), `${j.id} has rings, callIds, waves`);
    for (const o of j.dispatch.offers) {
      const p = partners.find((x) => x.id === o.partnerId);
      assert.ok(p.online && p.skills.includes(j.service), `${j.id}: ${p.id} can do ${j.service}`);
      assert.ok(km(j.location, p.home) <= RADIUS[o.wave], `${j.id}: ${p.id} is inside wave ${o.wave}`);
    }
    if (j.dispatch.assignedPartnerId) {
      const asked = j.dispatch.offers.map((o) => ({ id: o.partnerId, km: km(j.location, partners.find((x) => x.id === o.partnerId).home) }));
      const nearest = asked.sort((a, b) => a.km - b.km)[0];
      assert.equal(j.dispatch.assignedPartnerId, nearest.id, `${j.id}: the nearest partner gets it`);
      assert.ok(j.dispatch.offers.every((o) => (o.partnerId === nearest.id ? o.answer === 'accepted' : o.answer === 'taken')), `${j.id}: the others are taken`);
    }
    if (j.partner) assert.ok(j.partner.etaAt && j.partner.promisedEtaAt && typeof j.partner.km === 'number', `${j.id}: partner card has km and times`);
  }
  assert.deepEqual(fixtures.get('assigned-ringing').rings.map((r) => [r.reasons, r.state]), [[['assigned'], 'ringing']]);
  assert.equal(fixtures.get('assigned').rings[0].state, 'spoken_in_call');
  const late = fixtures.get('late');
  assert.ok(Date.parse(late.partner.etaAt) - Date.parse(late.partner.promisedEtaAt) >= 10 * 60_000, 'late means 10+ minutes past the promise');
  assert.ok(late.flags.some((f) => f.reason === 'late') && late.rings.at(-1).state === 'ringing');
  const none = fixtures.get('no_partner');
  assert.deepEqual(none.dispatch.waves.map((w) => w.asked), [0, 0, 0]);
  assert.equal(none.rings[0].reasons[0], 'no_partner');
  assert.equal(fixtures.get('refunded').cancel.via, 'voice');
  assert.equal(fixtures.get('cancelled').payment.status, 'none', 'cancelled before paying: nothing charged');
  assert.deepEqual(fixtures.get('partner_cancelled').dispatch.excludedPartnerIds, ['p-ravi']);
});

test('call summaries: sample calls for the voice learning archive match the contract', () => {
  const { summaries, lessons } = require('../contracts/fixtures/ondemand/call-summaries.json');
  const LANGS = ['en', 'hi', 'kn', 'ta', 'te'];
  const OUTCOMES = ['paid', 'picked_not_paid', 'quoted_not_picked', 'cancelled', 'handover', 'status_given', 'keep_trying', 'dropped', 'hung_up'];
  assert.ok(summaries.length >= 6);
  assert.equal(new Set(summaries.map((s) => s.callId)).size, summaries.length);
  for (const s of summaries) {
    assert.ok(LANGS.includes(s.lang), s.callId);
    assert.ok(OUTCOMES.includes(s.outcome), `${s.callId} outcome ${s.outcome}`);
    assert.ok(['booking', 'status', 'ring'].includes(s.kind), s.callId);
    const caller = s.transcript.filter((l) => l.who === 'caller');
    assert.equal(s.turns.caller, caller.length, `${s.callId} counts caller turns`);
    assert.equal(s.turns.rules + s.turns.claude + s.turns.unclear, s.turns.caller, `${s.callId} every turn is rules, Claude or unclear`);
    assert.equal(s.missed.length, s.turns.unclear, `${s.callId} keeps the words it missed`);
    if (s.lang !== 'en') for (const l of s.transcript.filter((x) => x.who !== 'screen')) assert.ok(l.en, `${s.callId}: English under every line`);
  }
  for (const l of lessons) assert.ok(summaries.some((s) => s.callId === l.callId), `lesson ${l.id} points at a call`);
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
  // A job that doesn't exist: 501 before W1 is merged, a typed failure after.
  const pay = await fetch(`${base}/api/od/jobs/x/pay`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
  assert.ok([400, 404, 409, 501].includes(pay.status), `pay on a missing job: ${pay.status}`);
  assert.equal((await pay.json()).ok, false);
  const answer = await fetch(`${base}/api/od/offers/o1/answer`, { method: 'POST', body: '{}' });
  assert.equal((await answer.json()).workstream, 'W2');
  assert.equal((await get('/api/od/nothing')).status, 404);
});

test('desk routes need staff', async () => {
  assert.equal((await get('/api/od/desk/jobs')).status, 401);
  const r = await get('/api/od/desk/jobs?state=no_partner', STAFF);
  assert.equal(r.status, 200);
  assert.ok(r.body.jobs.every((j) => j.state === 'no_partner'));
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
  events.publish({ type: 'call.summary', jobId: 'job-a', partnerIds: ['p-ravi'], data: { callId: 'c1' } }); // desk only
  events.publish({ type: 'job.updated', jobId: 'job-b', data: {} }); // another job
  events.publish({ type: 'job.updated', jobId: 'job-a', data: { job: { id: 'job-a' } } });
  const [c] = await customer;
  const [p] = await partner;
  assert.equal(c.type, 'job.updated');
  assert.equal(c.jobId, 'job-a');
  assert.equal(p.type, 'offer.new');
  assert.ok(events.history({ jobId: 'job-a' }).length >= 3);
  assert.equal(events.history({ jobId: 'job-a', types: ['call.summary'] }).length, 1, 'call summaries are saved for the archive');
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
