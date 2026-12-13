'use strict';

// W1: the on-demand job (contracts/ondemand.md sections 2, 3, 9 and 11): the
// moves, opId and versions, quotes, the pick, cancel, rings and payment.

process.env.DATABASE_FILE = ':memory:';
process.env.SUPABASE_URL = '';
process.env.SUPABASE_SECRET_KEY = '';
process.env.ANTHROPIC_API_KEY = '';
process.env.SARVAM_API_KEY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../server/ondemand/store');
const events = require('../server/ondemand/events');
const jobs = require('../server/ondemand/jobs');
const payment = require('../server/ondemand/payment');
const quote = require('../server/ondemand/quote');
const services = require('../server/data/services.json');

store.useDatabase(':memory:');
test.beforeEach(() => jobs.reset());

const KORAMANGALA = { lat: 12.9345, lng: 77.6268, address: '6th Block, Koramangala', via: 'web' };
const MYSURU = { lat: 12.2958, lng: 76.6394, via: 'web' };
const PARTNER = { id: 'p-ravi', firstName: 'Ravi', rating: 4.7, km: 1.2, etaMin: 6, etaAt: '2026-12-13T05:10:00.000Z', promisedEtaAt: '2026-12-13T05:10:00.000Z', lat: 12.9352, lng: 77.6245 };
// Bengaluru is UTC+5:30.
const IST = (hhmm) => `2026-12-13T${hhmm}:00+05:30`;

let n = 0;
const op = () => `op-${++n}`;

function newJob(service = 'wash', extra = {}) {
  const r = jobs.create({ opId: op(), service, qr: 'CF-DEMO1', location: KORAMANGALA, ...extra });
  assert.ok(r.ok, JSON.stringify(r));
  return r.job;
}

/** One step along the main path, as the agent, the customer, W2 or a partner would take it. */
function step(id, to) {
  const by = ['en_route', 'arrived', 'started', 'completed', 'partner_cancelled'].includes(to) ? 'partner' : 'system';
  let r;
  if (to === 'quoted') r = jobs.quote({ opId: op(), jobId: id });
  else if (to === 'paid') {
    assert.ok(jobs.choose({ opId: op(), jobId: id, optionId: 'wash-full', via: 'voice' }).ok);
    r = payment.pay({ opId: op(), jobId: id, result: 'success' });
  } else if (to === 'assigned') r = jobs.move({ opId: op(), jobId: id, to, by, patch: { partner: PARTNER, dispatch: { assignedPartnerId: PARTNER.id } } });
  else if (to === 'cancelled') r = jobs.move({ opId: op(), jobId: id, to, by: 'customer' });
  else if (to === 'refunded') r = payment.refund({ opId: op(), jobId: id });
  else r = jobs.move({ opId: op(), jobId: id, to, by });
  assert.ok(r.ok, `${to}: ${JSON.stringify(r)}`);
  return r.job;
}

const ROUTE = {
  draft: [],
  quoted: ['quoted'],
  paid: ['quoted', 'paid'],
  dispatching: ['quoted', 'paid', 'dispatching'],
  assigned: ['quoted', 'paid', 'dispatching', 'assigned'],
  en_route: ['quoted', 'paid', 'dispatching', 'assigned', 'en_route'],
  arrived: ['quoted', 'paid', 'dispatching', 'assigned', 'en_route', 'arrived'],
  started: ['quoted', 'paid', 'dispatching', 'assigned', 'en_route', 'arrived', 'started'],
  completed: ['quoted', 'paid', 'dispatching', 'assigned', 'en_route', 'arrived', 'started', 'completed'],
  no_partner: ['quoted', 'paid', 'dispatching', 'no_partner'],
  partner_cancelled: ['quoted', 'paid', 'dispatching', 'assigned', 'partner_cancelled'],
  cancelled: ['quoted', 'cancelled'],
  refunded: ['quoted', 'paid', 'cancelled', 'refunded'],
};

function jobIn(state, service = 'wash') {
  let job = newJob(service);
  for (const s of ROUTE[state]) job = step(job.id, s);
  assert.equal(job.state, state);
  return job;
}

/** Every event published while fn runs. */
function collect(fn) {
  const got = [];
  const listener = (e) => got.push(e);
  events.on(listener);
  try {
    fn();
  } finally {
    events.off(listener);
  }
  return got;
}

/* ---------- create, get, list, update ---------- */

test('create: a draft from the QR, stored, published, with the contract shape', () => {
  let made;
  const got = collect(() => (made = jobs.create({ opId: 'c-1', service: 'wash', qr: 'cf-demo1', location: KORAMANGALA })));
  assert.ok(made.ok);
  const job = made.job;
  assert.equal(job.state, 'draft');
  assert.equal(job.version, 1);
  assert.deepEqual(job.car, { carId: 'maruti-swift', name: 'Maruti Swift', segment: 'hatchback', fuel: 'petrol', year: 2019 });
  assert.deepEqual(job.customer, { name: 'Demo customer', phone: '+91 90000 00001' });
  assert.equal(job.payment.mode, 'full');
  assert.deepEqual(job.pick, { onScreen: false, reason: null, shownAt: null, heardTries: 0, via: null });
  assert.deepEqual(job.otp, { start: null });
  for (const k of ['rings', 'flags', 'extras', 'options', 'callIds']) assert.deepEqual(job[k], [], k);
  assert.deepEqual(job.timeline.map((t) => [t.state, t.by]), [['draft', 'customer']]);
  assert.deepEqual(jobs.get(job.id), job);
  assert.equal(got.length, 1);
  assert.equal(got[0].type, 'job.updated');
  assert.equal(got[0].data.job.id, job.id);
  assert.equal(jobs.create({ opId: 'c-2', service: 'wash', qr: 'NOPE' }).error, 'not_found');
  assert.deepEqual(jobs.create({ opId: 'c-3', service: 'ac' }).fields, ['service']);
  assert.deepEqual(jobs.create({ opId: 'c-4', service: 'wash', location: { lat: 'x' } }).fields, ['location']);
  assert.equal(jobs.get('nope'), null);
});

test('create: QR CF-DEMO2 has no customer; a breakdown pays the visit fee; no service yet is fine', () => {
  const j = jobs.create({ opId: op(), service: 'breakdown', qr: 'CF-DEMO2' }).job;
  assert.deepEqual(j.customer, {});
  assert.equal(j.car.segment, 'suv');
  assert.equal(j.payment.mode, 'visit_fee');
  const blank = jobs.create({ opId: op() }).job;
  assert.equal(blank.service, null);
  assert.equal(blank.location, null);
  const r = jobs.update({ opId: op(), jobId: blank.id, service: 'battery', location: KORAMANGALA });
  assert.equal(r.job.service, 'battery');
  assert.equal(r.job.payment.mode, 'full');
});

test('list: newest first, by state', () => {
  const a = newJob();
  const b = newJob();
  step(b.id, 'quoted');
  assert.deepEqual(jobs.list().map((j) => j.id), [b.id, a.id]);
  assert.deepEqual(jobs.list({ state: 'quoted' }).map((j) => j.id), [b.id]);
  jobs.reset();
  assert.deepEqual(jobs.list(), []);
});

test('update: facts only; a car with carId replaces, without fills in; location and car only before paying', () => {
  const job = newJob('battery');
  let r = jobs.update({ opId: op(), jobId: job.id, expectedVersion: 1, car: { fuel: 'cng' }, details: { symptoms: 'clicking' }, pick: { heardTries: 1 } });
  assert.ok(r.ok);
  assert.equal(r.job.version, 2);
  assert.equal(r.job.car.carId, 'maruti-swift');
  assert.equal(r.job.car.fuel, 'cng');
  assert.equal(r.job.details.symptoms, 'clicking');
  assert.equal(r.job.pick.heardTries, 1);
  r = jobs.update({ opId: op(), jobId: job.id, car: { carId: 'hyundai-creta', fuel: 'diesel' } });
  assert.deepEqual(r.job.car, { carId: 'hyundai-creta', name: 'Hyundai Creta', segment: 'suv', fuel: 'diesel' });
  assert.deepEqual(jobs.update({ opId: op(), jobId: job.id, state: 'paid' }).fields, ['state'], 'never the state');
  const extra = jobs.update({ opId: op(), jobId: job.id, turnSeq: 4, details: { when: 'now' } });
  assert.ok(extra.ok);
  assert.deepEqual(extra.ignored, ['turnSeq'], 'unknown keys are ignored and listed');
  assert.deepEqual(jobs.update({ opId: op(), jobId: job.id, car: { carId: 'tesla-x' } }).fields, ['car.carId']);
  assert.deepEqual(jobs.update({ opId: op(), jobId: job.id, pick: { via: 'fax' } }).fields, ['pick']);
  const paid = jobIn('paid');
  const moved = jobs.update({ opId: op(), jobId: paid.id, location: KORAMANGALA });
  assert.equal(moved.error, 'not_allowed');
  assert.deepEqual(moved.allowedActions, ['handover']);
  assert.ok(jobs.update({ opId: op(), jobId: paid.id, dispatch: { round: 1 }, partner: { id: 'p-x', firstName: 'X' } }).ok, 'W2 sets partner and dispatch any time');
});

test('update: unsafe flags safety once, and a breakdown quote is refused', () => {
  const job = newJob('breakdown');
  jobs.update({ opId: op(), jobId: job.id, details: { jobId: 'bd-flat' } });
  let r = jobs.update({ opId: op(), jobId: job.id, safety: { asked: true, safe: false, notes: 'On the flyover' } });
  assert.deepEqual(r.job.flags.map((f) => f.reason), ['safety']);
  r = jobs.update({ opId: op(), jobId: job.id, safety: { notes: 'Still on the flyover' } });
  assert.deepEqual(r.job.flags.map((f) => f.reason), ['safety']);
  const q = jobs.quote({ opId: op(), jobId: job.id });
  assert.equal(q.error, 'not_allowed');
  assert.equal(q.reason, 'safety');
  assert.deepEqual(q.allowedActions, ['handover']);
});

test('update: another service clears the options; quote again', () => {
  const job = jobIn('quoted');
  const r = jobs.update({ opId: op(), jobId: job.id, service: 'battery' });
  assert.equal(r.job.service, 'battery');
  assert.deepEqual(r.job.options, []);
  assert.equal(r.job.chosenOptionId, null);
  assert.equal(jobs.quote({ opId: op(), jobId: job.id }).job.options[0].brand, 'Livguard');
});

/* ---------- moves (section 2) ---------- */

// The table in contracts/ondemand.md section 2, written out again here.
const ALLOWED = {
  draft: ['quoted', 'cancelled'],
  quoted: ['quoted', 'paid', 'cancelled'],
  paid: ['dispatching', 'cancelled'],
  dispatching: ['assigned', 'no_partner', 'cancelled'],
  no_partner: ['dispatching', 'cancelled'],
  assigned: ['en_route', 'partner_cancelled', 'cancelled'],
  en_route: ['arrived', 'partner_cancelled', 'cancelled'],
  arrived: ['started'],
  started: ['completed'],
  completed: [],
  partner_cancelled: ['dispatching', 'cancelled'],
  cancelled: ['refunded'],
  refunded: [],
};
const STATES = Object.keys(ALLOWED);

test('moves: every allowed move works and every other one is refused with not_allowed', () => {
  for (const from of STATES) {
    for (const to of STATES) {
      let job = jobIn(from);
      // Conditions on two moves: paying needs an option chosen; a refund needs something paid.
      if (from === 'quoted' && to === 'paid') jobs.choose({ opId: op(), jobId: job.id, optionId: 'wash-foam', via: 'screen' });
      if (from === 'cancelled' && to === 'refunded') {
        job = newJob();
        for (const s of ['quoted', 'paid', 'cancelled']) job = step(job.id, s); // cancelled after paying
      }
      job = jobs.get(job.id);
      const r = jobs.move({ opId: op(), jobId: job.id, to, by: 'system' });
      if (ALLOWED[from].includes(to)) {
        assert.ok(r.ok, `${from} -> ${to}: ${JSON.stringify(r)}`);
        assert.equal(r.job.state, to);
        assert.equal(r.job.version, job.version + 1);
        assert.deepEqual(r.job.timeline.at(-1).state, to);
      } else {
        assert.equal(r.error, 'not_allowed', `${from} -> ${to} must be refused`);
        assert.deepEqual(r.allowedActions.filter((a) => !ALLOWED[from].includes(a)), [], `${from}: allowedActions come from the table`);
        const after = jobs.get(job.id);
        assert.equal(after.state, from);
        assert.equal(after.version, job.version, 'a refused move changes nothing');
      }
    }
  }
});

test('moves: paying needs an option; a refund needs something paid; keep trying at most twice', () => {
  const q = jobIn('quoted');
  const r = jobs.move({ opId: op(), jobId: q.id, to: 'paid', by: 'customer' });
  assert.equal(r.reason, 'no_option');
  assert.deepEqual(r.allowedActions, ['quoted', 'cancelled']);
  const c = jobIn('cancelled');
  assert.equal(payment.refund({ opId: op(), jobId: c.id }).reason, 'nothing_paid');
  const job = jobIn('no_partner');
  for (let i = 0; i < 2; i++) {
    assert.ok(jobs.move({ opId: op(), jobId: job.id, to: 'dispatching', by: 'customer', patch: { dispatch: { round: i + 2 } } }).ok, `keep trying ${i + 1}`);
    step(job.id, 'no_partner');
  }
  const third = jobs.move({ opId: op(), jobId: job.id, to: 'dispatching', by: 'customer' });
  assert.equal(third.error, 'not_allowed');
  assert.equal(third.reason, 'keep_trying_limit');
  assert.deepEqual(third.allowedActions, ['cancelled']);
  assert.equal(jobs.get(job.id).dispatch.round, 3);
  assert.equal(jobs.move({ opId: op(), jobId: job.id, to: 'flying' }).error, 'invalid');
  assert.equal(jobs.move({ opId: op(), jobId: 'nope', to: 'paid' }).error, 'not_found');
});

test('moves: the patch lands in the same version; partner_cancelled flags, clears the partner and excludes them next round', () => {
  const job = jobIn('assigned');
  assert.equal(job.partner.firstName, 'Ravi');
  let got;
  const evs = collect(() => (got = jobs.move({ opId: op(), jobId: job.id, to: 'partner_cancelled', by: 'partner' })));
  assert.deepEqual(got.job.flags.map((f) => f.reason), ['partner_cancelled']);
  assert.equal(got.job.partner.id, 'p-ravi', 'the screen can say who cancelled');
  assert.deepEqual(evs.map((e) => e.type), ['job.updated', 'job.flagged']);
  assert.deepEqual(evs[0].partnerIds, ['p-ravi']);
  const again = jobs.move({ opId: op(), jobId: job.id, to: 'dispatching', by: 'system', patch: { dispatch: { round: 2 } } });
  assert.equal(again.job.partner, null);
  assert.deepEqual(again.job.dispatch.excludedPartnerIds, ['p-ravi']);
  assert.equal(again.job.dispatch.round, 2);
  assert.equal(again.job.version, got.job.version + 1);
  const assigned = jobs.move({ opId: op(), jobId: job.id, to: 'assigned', by: 'system', patch: { partner: { ...PARTNER, id: 'p-murali', firstName: 'Murali' } } });
  assert.ok(assigned.job.flags[0].resolvedAt, 'someone new is coming: partner_cancelled is resolved');
  assert.deepEqual(assigned.job.timeline.map((t) => t.state), ['draft', 'quoted', 'paid', 'dispatching', 'assigned', 'partner_cancelled', 'dispatching', 'assigned']);
});

test('moves: no_partner is flagged once', () => {
  const job = jobIn('no_partner');
  assert.deepEqual(job.flags.map((f) => f.reason), ['no_partner']);
  const r = jobs.flag({ opId: op(), jobId: job.id, reason: 'no_partner' });
  assert.equal(r.job.version, job.version, 'an open flag is not added twice');
});

/* ---------- opId and versions ---------- */

test('opId: a repeated opId returns the first result and changes nothing', () => {
  const a = jobs.create({ opId: 'same-create', service: 'wash', qr: 'CF-DEMO1', location: KORAMANGALA });
  const b = jobs.create({ opId: 'same-create', service: 'battery' });
  assert.deepEqual(b, a);
  assert.equal(jobs.list().length, 1);
  const q1 = jobs.quote({ opId: 'same-quote', jobId: a.job.id, expectedVersion: 1 });
  const q2 = jobs.quote({ opId: 'same-quote', jobId: a.job.id, expectedVersion: 1 });
  assert.deepEqual(q2, q1);
  assert.equal(jobs.get(a.job.id).version, 2);
  let events1;
  const evs = collect(() => (events1 = payment.pay({ opId: 'same-quote', jobId: a.job.id, result: 'success' })));
  assert.deepEqual(events1, q1, 'the opId is the key, whatever the command');
  assert.equal(evs.length, 0, 'no event on a replay');
  // Failures are not stored, so an opId can be retried.
  assert.equal(jobs.choose({ opId: 'retry', jobId: a.job.id, optionId: 'nope', via: 'voice' }).error, 'invalid');
  assert.ok(jobs.choose({ opId: 'retry', jobId: a.job.id, optionId: 'wash-deep', via: 'voice' }).ok);
});

test('stale_version: an old expectedVersion is refused with the current one', () => {
  const job = newJob();
  assert.ok(jobs.update({ opId: op(), jobId: job.id, expectedVersion: 1, details: { when: 'now' } }).ok);
  const r = jobs.update({ opId: op(), jobId: job.id, expectedVersion: 1, details: { when: 'later' } });
  assert.equal(r.error, 'stale_version');
  assert.deepEqual(r.current, { version: 2 });
  assert.equal(jobs.quote({ opId: op(), jobId: job.id, expectedVersion: 1 }).error, 'stale_version');
  assert.equal(jobs.get(job.id).details.when, 'now');
  assert.ok(jobs.quote({ opId: op(), jobId: job.id, expectedVersion: 2 }).ok);
});

/* ---------- quotes (section 2) ---------- */

test('quote: wash, three packages at the segment price', () => {
  for (const [qr, segment] of [['CF-DEMO1', 'hatchback'], ['CF-DEMO3', 'sedan'], ['CF-DEMO2', 'suv']]) {
    const job = jobs.create({ opId: op(), service: 'wash', qr, location: KORAMANGALA }).job;
    const r = jobs.quote({ opId: op(), jobId: job.id, expectedVersion: 1 });
    assert.equal(r.job.state, 'quoted');
    assert.deepEqual(r.job.options.map((o) => o.id), ['wash-foam', 'wash-full', 'wash-deep']);
    for (const [i, pk] of services.services.wash.packages.entries()) {
      const o = r.job.options[i];
      assert.equal(o.totalPaise, pk.price[segment]);
      assert.equal(o.payNowPaise, pk.price[segment]);
      assert.equal(o.title, pk.name);
    }
  }
  const swift = jobIn('quoted');
  assert.deepEqual(swift.options.map((o) => o.totalPaise), [29900, 49900, 129900]);
  assert.deepEqual(swift.timeline.at(-1), { state: 'quoted', at: swift.timeline.at(-1).at, by: 'agent' });
});

test('quote: battery, one option per brand for the fitment spec, minus the old-battery credit', () => {
  const credit = services.services.battery.oldBatteryCreditPaise;
  const cases = [
    [{ carId: 'hyundai-creta', fuel: 'diesel' }, '65Ah'], // fitment
    [{ carId: 'hyundai-creta', fuel: 'petrol' }, '45Ah'], // fitment, other fuel
    [{ carId: 'maruti-celerio', fuel: 'petrol' }, '35Ah'], // not in fitment: hatchback
    [{ carId: 'toyota-innova', fuel: 'petrol' }, '65Ah'], // not in fitment: suv
    [{ name: 'Some sedan', segment: 'sedan' }, '45Ah'], // unknown model, segment only
  ];
  for (const [car, spec] of cases) {
    const job = jobs.create({ opId: op(), service: 'battery', car, location: KORAMANGALA }).job;
    const r = jobs.quote({ opId: op(), jobId: job.id });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.job.details.spec, spec, JSON.stringify(car));
    assert.deepEqual(r.job.options.map((o) => [o.brand, o.warrantyYears]), [['Livguard', 2], ['Exide', 3], ['Amaron', 4]]);
    for (const o of r.job.options) {
      const tier = o.id.split('-').at(-1);
      assert.equal(o.totalPaise, services.services.battery.specs[spec][tier] - credit);
      assert.equal(o.payNowPaise, o.totalPaise);
      assert.equal(o.title, `${o.brand} ${spec}, ${o.warrantyYears}-year warranty`);
      assert.deepEqual(o.lines.at(-1), { name: 'Old battery credit', pricePaise: -credit });
    }
  }
  const creta = jobs.create({ opId: op(), service: 'battery', qr: 'CF-DEMO2', location: KORAMANGALA }).job;
  assert.deepEqual(jobs.quote({ opId: op(), jobId: creta.id }).job.options.map((o) => o.totalPaise), [680000, 780000, 920000]);
  const nocar = jobs.create({ opId: op(), service: 'battery', location: KORAMANGALA }).job;
  assert.deepEqual(jobs.quote({ opId: op(), jobId: nocar.id }).fields, ['car']);
});

function breakdownQuote(details, now = IST('11:00')) {
  const job = jobs.create({ opId: op(), service: 'breakdown', qr: 'CF-DEMO3', location: KORAMANGALA }).job;
  jobs.update({ opId: op(), jobId: job.id, details, safety: { asked: true, safe: true } });
  const r = jobs.quote({ opId: op(), jobId: job.id, now });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.job.options.length, 1);
  return r.job;
}

test('quote: breakdown, one option, the visit fee now; tow km past 10; the night extra 22:00 to 06:00', () => {
  const fee = services.visitFeePaise;
  const night = services.nightExtraPaise;
  let o = breakdownQuote({ jobId: 'bd-flat' }).options[0];
  assert.deepEqual([o.id, o.totalPaise, o.payNowPaise, o.lines.length], ['bd-flat', 39900, fee, 1]);
  o = breakdownQuote({ jobId: 'bd-flat' }, IST('23:30')).options[0];
  assert.equal(o.totalPaise, 39900 + night);
  assert.equal(o.payNowPaise, fee, 'pay now is still the visit fee');
  for (const [t, isNight] of [['21:59', false], ['22:00', true], ['02:00', true], ['05:59', true], ['06:00', false]]) {
    assert.equal(breakdownQuote({ jobId: 'bd-jump' }, IST(t)).options[0].totalPaise, 49900 + (isNight ? night : 0), t);
    assert.equal(quote.isNight(new Date(IST(t))), isNight, t);
  }
  // Towing: 10 km included, then 50 rupees a km, rounded up.
  assert.equal(breakdownQuote({ jobId: 'bd-tow', towKm: 8 }).options[0].totalPaise, 149900);
  const tow = breakdownQuote({ jobId: 'bd-tow', towKm: 14.2 });
  assert.equal(tow.details.towKm, 15);
  assert.deepEqual(tow.options[0].lines.map((l) => l.pricePaise), [149900, 5 * 5000]);
  assert.equal(tow.options[0].totalPaise, 149900 + 25000);
  assert.equal(breakdownQuote({ jobId: 'bd-tow', towKm: 14.2 }, IST('23:00')).options[0].totalPaise, 149900 + 25000 + night);
  const byPoint = breakdownQuote({ jobId: 'bd-tow', towTo: { lat: 13.0358, lng: 77.597 } }); // Hebbal, about 12 km straight
  assert.equal(byPoint.details.towKm, Math.ceil(quote.km(KORAMANGALA, { lat: 13.0358, lng: 77.597 }) * 1.4));
  assert.ok(byPoint.options[0].totalPaise > 149900);
  const unknownKm = breakdownQuote({ jobId: 'bd-tow' }).options[0];
  assert.equal(unknownKm.totalPaise, 149900);
  assert.match(unknownKm.note, /₹50 a km/);
  // Not sure: the visit fee only; fuel is extra at the pump.
  const check = breakdownQuote({ jobId: 'bd-check' }).options[0];
  assert.deepEqual([check.totalPaise, check.payNowPaise], [null, fee]);
  assert.match(breakdownQuote({ jobId: 'bd-fuel' }).options[0].note, /pump price/);
  const nojob = jobs.create({ opId: op(), service: 'breakdown', location: KORAMANGALA }).job;
  assert.deepEqual(jobs.quote({ opId: op(), jobId: nojob.id }).fields, ['details.jobId']);
});

test('quote: out of area past 25 km from the centre: refused and flagged; no location is invalid', () => {
  const job = jobs.create({ opId: op(), service: 'wash', qr: 'CF-DEMO1', location: MYSURU }).job;
  const r = jobs.quote({ opId: op(), jobId: job.id });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'not_allowed');
  assert.equal(r.reason, 'out_of_area');
  assert.deepEqual(r.job.flags.map((f) => f.reason), ['out_of_area']);
  assert.equal(jobs.get(job.id).state, 'draft');
  jobs.quote({ opId: op(), jobId: job.id });
  assert.equal(jobs.get(job.id).flags.length, 1, 'flagged once');
  // Electronic City is about 16 km out: still in.
  const ecity = jobs.create({ opId: op(), service: 'wash', qr: 'CF-DEMO1', location: { lat: 12.8452, lng: 77.6602 } }).job;
  assert.ok(jobs.quote({ opId: op(), jobId: ecity.id }).ok);
  assert.equal(quote.outOfArea({ lat: 12.9716, lng: 77.5946 + 0.24 }), true); // about 26 km east
  const noloc = jobs.create({ opId: op(), service: 'wash', qr: 'CF-DEMO1' }).job;
  assert.deepEqual(jobs.quote({ opId: op(), jobId: noloc.id }).fields, ['location']);
  assert.equal(jobs.quote({ opId: op(), jobId: jobIn('paid').id }).error, 'not_allowed', 'no quote after paying');
});

test('quote again (quoted -> quoted) keeps a choice that still exists', () => {
  const job = jobIn('quoted');
  jobs.choose({ opId: op(), jobId: job.id, optionId: 'wash-deep', via: 'voice' });
  const r = jobs.quote({ opId: op(), jobId: job.id });
  assert.equal(r.job.chosenOptionId, 'wash-deep');
  assert.deepEqual(r.job.timeline.map((t) => t.state), ['draft', 'quoted', 'quoted']);
  const swap = jobs.update({ opId: op(), jobId: job.id, car: { carId: 'hyundai-creta' } });
  assert.equal(jobs.quote({ opId: op(), jobId: swap.job.id }).job.payment.amountPaise, 179900, 'the amount follows the new price');
});

/* ---------- the pick (section 3) ---------- */

test('choose: by voice, then by screen replaces it; the amount follows; invalid and early picks refused', () => {
  const job = jobIn('quoted');
  let r = jobs.choose({ opId: op(), jobId: job.id, optionId: 'wash-full', via: 'voice' });
  assert.equal(r.job.chosenOptionId, 'wash-full');
  assert.equal(r.job.pick.via, 'voice');
  assert.equal(r.job.details.packageId, 'wash-full');
  assert.equal(r.job.payment.amountPaise, 49900);
  r = jobs.choose({ opId: op(), jobId: job.id, optionId: 'wash-foam', via: 'screen' });
  assert.equal(r.job.chosenOptionId, 'wash-foam');
  assert.equal(r.job.pick.via, 'screen');
  assert.equal(r.job.payment.amountPaise, 29900);
  const before = r.job.version;
  r = jobs.choose({ opId: op(), jobId: job.id, optionId: 'wash-foam', via: 'voice' });
  assert.equal(r.job.version, before, 'the same option again changes nothing');
  assert.equal(r.job.pick.via, 'screen');
  assert.deepEqual(jobs.choose({ opId: op(), jobId: job.id, optionId: 'wash-gold', via: 'voice' }).fields, ['optionId']);
  assert.deepEqual(jobs.choose({ opId: op(), jobId: job.id, optionId: 'wash-foam', via: 'telepathy' }).fields, ['via']);
  assert.equal(jobs.choose({ opId: op(), jobId: newJob().id, optionId: 'wash-foam', via: 'voice' }).error, 'not_allowed');
});

test('choose: a spoken pick and a tap at the same moment leave one choice, the first', () => {
  const job = jobIn('quoted');
  const spoken = jobs.choose({ opId: op(), jobId: job.id, optionId: 'wash-deep', via: 'voice', expectedVersion: job.version });
  const tapped = jobs.choose({ opId: op(), jobId: job.id, optionId: 'wash-foam', via: 'screen', expectedVersion: job.version });
  assert.ok(spoken.ok);
  assert.equal(tapped.error, 'stale_version');
  const now = jobs.get(job.id);
  assert.equal(now.chosenOptionId, 'wash-deep');
  assert.equal(now.pick.via, 'voice');
});

test('choose: a battery pick sets the tier', () => {
  const job = jobs.create({ opId: op(), service: 'battery', qr: 'CF-DEMO1', location: KORAMANGALA }).job;
  jobs.quote({ opId: op(), jobId: job.id });
  const r = jobs.choose({ opId: op(), jobId: job.id, optionId: 'bat-35Ah-standard', via: 'voice' });
  assert.equal(r.job.details.tier, 'standard');
  assert.equal(r.job.payment.amountPaise, 540000 - 100000);
});

test('showOptions: the screen backup is set once; a tap or a spoken pick both still work', () => {
  const job = jobIn('quoted');
  const r = jobs.showOptions({ opId: op(), jobId: job.id, reason: 'not_understood' });
  assert.equal(r.job.pick.onScreen, true);
  assert.equal(r.job.pick.reason, 'not_understood');
  assert.ok(r.job.pick.shownAt);
  const again = jobs.showOptions({ opId: op(), jobId: job.id, reason: 'call_dropped' });
  assert.equal(again.job.version, r.job.version, 'a second call changes nothing');
  assert.equal(again.job.pick.reason, 'not_understood');
  assert.deepEqual(jobs.showOptions({ opId: op(), jobId: job.id, reason: 'bored' }).fields, ['reason']);
  assert.equal(jobs.showOptions({ opId: op(), jobId: newJob().id, reason: 'asked' }).error, 'not_allowed');
  const tap = jobs.choose({ opId: op(), jobId: job.id, optionId: 'wash-deep', via: 'screen' });
  assert.equal(tap.job.pick.via, 'screen');
  assert.equal(tap.job.pick.onScreen, true, 'the cards stay until paid');
});

/* ---------- payment ---------- */

test('pay: success with an option chosen -> paid; the second failure flags payment_failed', () => {
  const job = jobIn('quoted');
  assert.equal(payment.pay({ opId: op(), jobId: job.id, result: 'success' }).reason, 'no_option');
  jobs.choose({ opId: op(), jobId: job.id, optionId: 'wash-full', via: 'voice' });
  let r = payment.pay({ opId: op(), jobId: job.id, result: 'fail' });
  assert.ok(r.ok);
  assert.equal(r.paid, false);
  assert.equal(r.job.state, 'quoted');
  assert.equal(r.job.payment.status, 'failed');
  assert.equal(r.job.payment.failures, 1);
  assert.deepEqual(r.job.flags, []);
  let evs;
  const got = collect(() => (evs = payment.pay({ opId: op(), jobId: job.id, result: 'fail' })));
  assert.deepEqual(evs.job.flags.map((f) => f.reason), ['payment_failed']);
  assert.ok(got.some((e) => e.type === 'job.flagged' && e.data.reason === 'payment_failed'));
  r = payment.pay({ opId: op(), jobId: job.id, result: 'fail' });
  assert.equal(r.job.flags.length, 1, 'flagged once');
  const paid = collect(() => (r = payment.pay({ opId: op(), jobId: job.id, result: 'success' })));
  assert.equal(r.paid, true);
  assert.equal(r.job.state, 'paid');
  assert.deepEqual([r.job.payment.status, r.job.payment.amountPaise, r.job.payment.mode], ['paid', 49900, 'full']);
  assert.match(r.job.payment.ref, /^DEMO-UPI-\d{4}$/);
  assert.equal(r.job.timeline.at(-1).by, 'customer');
  assert.equal(paid[0].data.job.state, 'paid', 'dispatch (W2) starts from this job.updated');
  assert.equal(payment.pay({ opId: op(), jobId: job.id, result: 'success' }).error, 'not_allowed', 'not twice');
  assert.deepEqual(payment.pay({ opId: op(), jobId: job.id, result: 'maybe' }).fields, ['result']);
});

test('pay: dispatch starting at once on "paid" (as W2 does) still reaches everyone after "paid"', () => {
  const job = jobIn('quoted');
  jobs.choose({ opId: op(), jobId: job.id, optionId: 'wash-foam', via: 'voice' });
  const w2 = (e) => {
    if (e.type === 'job.updated' && e.data.job.state === 'paid') jobs.move({ opId: `start-${e.jobId}`, jobId: e.jobId, to: 'dispatching', by: 'system', patch: { dispatch: { round: 1 } } });
  };
  events.on(w2);
  let states;
  try {
    states = collect(() => payment.pay({ opId: op(), jobId: job.id, result: 'success' })).map((e) => e.data.job.state);
  } finally {
    events.off(w2);
  }
  assert.deepEqual(states, ['paid', 'dispatching']);
  assert.equal(jobs.get(job.id).state, 'dispatching');
});

test('pay: a breakdown pays the visit fee now', () => {
  const job = breakdownQuote({ jobId: 'bd-tow', towKm: 20 });
  jobs.choose({ opId: op(), jobId: job.id, optionId: 'bd-tow', via: 'voice' });
  const r = payment.pay({ opId: op(), jobId: job.id, result: 'success' });
  assert.deepEqual([r.job.payment.mode, r.job.payment.amountPaise], ['visit_fee', services.visitFeePaise]);
});

/* ---------- cancel by voice (section 3, "After booking") ---------- */

test('cancel: before paying, nothing charged', () => {
  for (const state of ['draft', 'quoted']) {
    const job = jobIn(state);
    const r = jobs.cancel({ opId: op(), jobId: job.id, reason: 'changed_mind' });
    assert.ok(r.ok, state);
    assert.equal(r.job.state, 'cancelled');
    assert.equal(r.refunded, false);
    assert.equal(r.job.payment.status, 'none');
    assert.deepEqual({ ...r.job.cancel, at: null }, { by: 'customer', via: 'voice', reason: 'changed_mind', at: null });
    assert.deepEqual(r.job.flags, []);
  }
});

test('cancel: paid, dispatching, no_partner -> cancelled and refunded', () => {
  for (const state of ['paid', 'dispatching', 'no_partner']) {
    const job = jobIn(state);
    let r;
    const evs = collect(() => (r = jobs.cancel({ opId: `cancel-${state}`, jobId: job.id, reason: state === 'no_partner' ? 'no_partner' : 'changed_mind' })));
    assert.ok(r.ok, state);
    assert.equal(r.job.state, 'refunded');
    assert.equal(r.refunded, true);
    assert.equal(r.refundPaise, 49900);
    assert.equal(r.job.payment.status, 'refunded');
    assert.deepEqual(r.job.timeline.slice(-2).map((t) => [t.state, t.by]), [['cancelled', 'customer'], ['refunded', 'system']]);
    assert.ok(!r.job.flags.some((f) => f.reason === 'cancelled_after_assign'), state);
    assert.ok(r.job.flags.every((f) => f.resolvedAt), `${state}: open flags are settled`);
    assert.deepEqual(evs.filter((e) => e.type === 'job.updated').map((e) => e.data.job.state), ['cancelled', 'refunded']);
    assert.deepEqual(jobs.cancel({ opId: `cancel-${state}`, jobId: job.id, reason: 'other' }), r, 'a replay returns the first result');
  }
});

test('cancel: assigned, en_route, partner_cancelled -> refunded in full, flagged cancelled_after_assign', () => {
  for (const state of ['assigned', 'en_route', 'partner_cancelled']) {
    const job = jobIn(state);
    const r = jobs.cancel({ opId: op(), jobId: job.id, reason: state === 'partner_cancelled' ? 'partner_cancelled' : 'late' });
    assert.ok(r.ok, state);
    assert.equal(r.job.state, 'refunded');
    assert.equal(r.job.payment.status, 'refunded');
    assert.ok(r.job.flags.some((f) => f.reason === 'cancelled_after_assign' && !f.resolvedAt), state);
  }
});

test('cancel: refused from arrived on, with handover; already cancelled says so', () => {
  for (const state of ['arrived', 'started', 'completed']) {
    const job = jobIn(state);
    const r = jobs.cancel({ opId: op(), jobId: job.id, reason: 'changed_mind' });
    assert.equal(r.error, 'not_allowed', state);
    assert.deepEqual(r.allowedActions, ['handover']);
    assert.equal(jobs.get(job.id).state, state);
    assert.equal(jobs.get(job.id).version, job.version);
  }
  for (const state of ['cancelled', 'refunded']) {
    const job = jobIn(state);
    const r = jobs.cancel({ opId: op(), jobId: job.id, reason: 'changed_mind' });
    assert.ok(r.ok);
    assert.equal(r.already, true);
    assert.equal(r.job.version, job.version);
    assert.equal(r.refund, state === 'refunded' ? 'refunded' : 'none');
  }
  assert.deepEqual(jobs.cancel({ opId: op(), jobId: jobIn('quoted').id, reason: 'bored' }).fields, ['reason']);
  assert.equal(jobs.cancel({ opId: op(), jobId: 'nope' }).error, 'not_found');
});

/* ---------- rings (section 9) ---------- */

test('rings: start, a second reason joins the ringing ring, answer; answer only while ringing', () => {
  const job = jobIn('assigned');
  let r = jobs.ring({ opId: op(), jobId: job.id, reason: 'assigned' });
  assert.equal(r.ringId, 'rg-1');
  assert.equal(r.joined, false);
  assert.deepEqual(r.job.rings.map((x) => [x.id, x.reasons, x.state]), [['rg-1', ['assigned'], 'ringing']]);
  r = jobs.ring({ opId: op(), jobId: job.id, reason: 'late' });
  assert.equal(r.ringId, 'rg-1');
  assert.equal(r.joined, true);
  assert.deepEqual(r.job.rings.map((x) => x.reasons), [['assigned', 'late']], 'one ring at a time');
  const v = r.job.version;
  r = jobs.ring({ opId: op(), jobId: job.id, reason: 'late' });
  assert.equal(r.job.version, v, 'the same news again changes nothing');
  r = jobs.answerRing({ opId: op(), jobId: job.id, ringId: 'rg-1' });
  assert.equal(r.job.rings[0].state, 'answered');
  assert.equal(jobs.answerRing({ opId: op(), jobId: job.id, ringId: 'rg-1' }).error, 'not_allowed');
  assert.equal(jobs.declineRing({ opId: op(), jobId: job.id, ringId: 'rg-1' }).error, 'not_allowed');
  assert.equal(jobs.answerRing({ opId: op(), jobId: job.id, ringId: 'rg-9' }).error, 'not_found');
  // The call that follows the answer is linked to the ring.
  r = jobs.addCall({ jobId: job.id, callId: 'call-ring-1' });
  assert.equal(r.job.rings[0].callId, 'call-ring-1');
  assert.ok(r.job.callIds.includes('call-ring-1'));
  assert.equal(jobs.addCall({ jobId: job.id, callId: 'call-ring-1' }).job.version, r.job.version, 'addCall twice changes nothing');
  // Answered, so the next news is a new ring.
  r = jobs.ring({ opId: op(), jobId: job.id, reason: 'partner_cancelled' });
  assert.equal(r.ringId, 'rg-2');
  assert.deepEqual(r.job.rings.map((x) => x.state), ['answered', 'ringing']);
});

test('rings: decline, missed, spoken in a call', () => {
  const job = jobIn('no_partner');
  jobs.ring({ opId: op(), jobId: job.id, reason: 'no_partner' });
  let r = jobs.declineRing({ opId: op(), jobId: job.id, ringId: 'rg-1' });
  assert.equal(r.job.rings[0].state, 'declined');
  assert.ok(r.job.rings[0].endedAt);
  jobs.ring({ opId: op(), jobId: job.id, reason: 'no_partner' });
  r = jobs.endRing({ opId: op(), jobId: job.id, ringId: 'rg-2', state: 'missed' });
  assert.equal(r.job.rings[1].state, 'missed');
  assert.ok(r.job.rings[1].endedAt);
  jobs.ring({ opId: op(), jobId: job.id, reason: 'assigned' });
  r = jobs.endRing({ opId: op(), jobId: job.id, ringId: 'rg-3', state: 'spoken_in_call', callId: 'call-status-1' });
  assert.equal(r.job.rings[2].state, 'spoken_in_call');
  assert.equal(r.job.rings[2].callId, 'call-status-1');
  assert.ok(r.job.callIds.includes('call-status-1'));
  assert.deepEqual(jobs.endRing({ opId: op(), jobId: job.id, ringId: 'rg-3', state: 'answered' }).fields, ['state']);
  assert.equal(jobs.endRing({ opId: op(), jobId: job.id, ringId: 'rg-3', state: 'missed' }).error, 'not_allowed');
  assert.deepEqual(jobs.ring({ opId: op(), jobId: job.id, reason: 'birthday' }).fields, ['reason']);
});

test('rings: a ring arrives in job.updated, never as its own event', () => {
  const job = jobIn('assigned');
  const evs = collect(() => jobs.ring({ opId: op(), jobId: job.id, reason: 'assigned' }));
  assert.deepEqual(evs.map((e) => e.type), ['job.updated']);
  assert.equal(evs[0].data.job.rings[0].state, 'ringing');
  assert.deepEqual(evs[0].partnerIds, ['p-ravi']);
});

/* ---------- flags, handover, calls ---------- */

test('flag and handover: once while open; unknown reasons refused', () => {
  const job = newJob();
  let r = jobs.handover({ opId: op(), jobId: job.id, reason: 'out_of_scope' });
  assert.deepEqual(r.job.flags.map((f) => [f.reason, f.note]), [['handover', 'out_of_scope']]);
  r = jobs.flag({ opId: op(), jobId: job.id, reason: 'late' });
  assert.deepEqual(r.job.flags.map((f) => f.reason), ['handover', 'late']);
  assert.equal(r.job.state, 'draft', 'a flag is not a state');
  assert.deepEqual(jobs.flag({ opId: op(), jobId: job.id, reason: 'grumpy' }).fields, ['reason']);
});

test('addCall: the first call is the booking call; every call is kept', () => {
  const job = newJob();
  let r = jobs.addCall({ jobId: job.id, callId: 'call-1' });
  assert.equal(r.job.callId, 'call-1');
  r = jobs.addCall({ jobId: job.id, callId: 'call-2' });
  assert.equal(r.job.callId, 'call-1');
  assert.deepEqual(r.job.callIds, ['call-1', 'call-2']);
  assert.deepEqual(jobs.addCall({ jobId: job.id }).fields, ['callId']);
  const withCall = jobs.create({ opId: op(), service: 'wash', callId: 'call-booking' }).job;
  assert.deepEqual([withCall.callId, withCall.callIds], ['call-booking', ['call-booking']]);
});

test('storage: od_jobs keeps the state, service and partner columns in step', () => {
  const job = jobIn('assigned');
  const row = store.db().prepare('SELECT state, service, partner_id, data FROM od_jobs WHERE id = ?').get(job.id);
  assert.deepEqual([row.state, row.service, row.partner_id], ['assigned', 'wash', 'p-ravi']);
  assert.equal(JSON.parse(row.data).version, job.version);
});
