'use strict';

/**
 * Writes contracts/fixtures/ondemand/<name>.json: one sample on-demand job in
 * each state of contracts/ondemand.md section 2, so the screens (customer,
 * partner, desk) can be built before the jobs backend exists.
 *
 *   node scripts/build-od-fixtures.js
 *
 * Prices come from server/data/services.json, partners from partners.json.
 * The real quote logic belongs to server/ondemand/quote.js (workstream W1);
 * this file only needs enough of it to make believable samples.
 */

const fs = require('node:fs');
const path = require('node:path');

const services = require('../server/data/services.json');
const { partners } = require('../server/data/partners.json');
const { catalogue } = require('../server/pricing');

const OUT = path.join(__dirname, '..', 'contracts', 'fixtures', 'ondemand');
const T0 = Date.parse('2026-12-13T05:00:00Z'); // 10:30 in Bengaluru
const at = (sec) => new Date(T0 + sec * 1000).toISOString();
const carOf = (id, fuel, year) => {
  const c = [...catalogue.cars, ...catalogue.moreCars].find((x) => x.id === id);
  return { carId: c.id, name: c.name, segment: c.segment, fuel, year };
};
const partnerCard = (p, etaMin, lat, lng) => ({ id: p.id, firstName: p.firstName, rating: p.rating, etaMin, lat, lng });

/* ---------- options, from services.json ---------- */

function washOptions(segment) {
  return services.services.wash.packages.map((pk) => ({
    id: pk.id,
    title: pk.name,
    lines: [{ name: pk.name, pricePaise: pk.price[segment] }],
    totalPaise: pk.price[segment],
    payNowPaise: pk.price[segment],
    note: `About ${pk.minutes} minutes`,
  }));
}

function breakdownOption(jobId) {
  const j = services.services.breakdown.jobs.find((x) => x.id === jobId);
  const fee = services.visitFeePaise;
  if (j.price == null) {
    return [{ id: j.id, title: j.name, lines: [{ name: 'Visit fee', pricePaise: fee }], totalPaise: null, payNowPaise: fee, note: 'The mechanic tells you the repair price on the spot, before starting.' }];
  }
  return [{ id: j.id, title: j.name, lines: [{ name: j.name, pricePaise: j.price }], totalPaise: j.price, payNowPaise: fee, note: 'Pay the visit fee now and the rest when the job is done.' }];
}

function batteryOptions(car) {
  const b = services.services.battery;
  const spec = b.fitment[`${car.carId}|${car.fuel}`] || b.segmentSpec[car.segment];
  return b.tiers.map((tier) => {
    const price = b.specs[spec][tier];
    const { brand, warrantyYears } = b.brands[tier];
    return {
      id: `bat-${spec}-${tier}`,
      title: `${brand} ${spec}, ${warrantyYears}-year warranty`,
      brand,
      warrantyYears,
      lines: [
        { name: `${brand} ${spec} battery`, pricePaise: price },
        { name: 'Old battery credit', pricePaise: -b.oldBatteryCreditPaise },
      ],
      totalPaise: price - b.oldBatteryCreditPaise,
      payNowPaise: price - b.oldBatteryCreditPaise,
      note: 'Fitting included; we take the old battery',
    };
  });
}

/* ---------- one job, moved along ---------- */

const ravi = partners.find((p) => p.real);
const kavya = partners.find((p) => p.id === 'p-kavya');
const suresh = partners.find((p) => p.id === 'p-suresh');
const HOME = { lat: 12.9345, lng: 77.6268, accuracyM: 18, address: '4th Cross, 6th Block, Koramangala', landmark: 'Near Sony World signal', via: 'web' };

function base(id, service, car, extra = {}) {
  return {
    id: `fx-${id}`,
    ref: `CF-${String(1000 + Object.keys(fixtures).length * 37).slice(-4)}`,
    version: 1,
    service,
    state: 'draft',
    customer: { id: 'cust-demo', phone: '+91 90000 00001', name: 'Demo customer' },
    car,
    location: HOME,
    safety: { asked: service === 'breakdown', safe: service === 'breakdown' ? true : null },
    details: {},
    options: [],
    chosenOptionId: null,
    pick: { onScreen: false, reason: null, shownAt: null, heardTries: 0, via: null },
    payment: { mode: services.services[service].pay, amountPaise: 0, status: 'none', ref: null },
    dispatch: { wave: 0, startedAt: null, offers: [], assignedPartnerId: null, scoreBreakdown: null },
    partner: null,
    otp: { start: null },
    extras: [],
    flags: [],
    timeline: [{ state: 'draft', at: at(0), by: 'customer' }],
    callId: `call-fx-${id}`,
    createdAt: at(0),
    updatedAt: at(0),
    ...extra,
  };
}

function move(job, state, sec, by) {
  job.state = state;
  job.version += 1;
  job.timeline.push({ state, at: at(sec), by });
  job.updatedAt = at(sec);
  return job;
}

const clone = (x) => JSON.parse(JSON.stringify(x));
const fixtures = {};

// Wash, from draft to rated.
const swift = carOf('maruti-swift', 'petrol', 2019);
let j = base('draft', 'wash', swift);
fixtures.draft = clone(j);

j = clone(j);
j.id = 'fx-quoted';
j.details = { packageId: null, when: 'now' };
j.options = washOptions(swift.segment);
move(j, 'quoted', 70, 'agent');
fixtures.quoted = clone(j);

// The same quote, sent to the screen: two picks the assistant couldn't understand.
const onScreen = clone(j);
onScreen.id = 'fx-quoted-onscreen';
onScreen.pick = { onScreen: true, reason: 'not_understood', shownAt: at(88), heardTries: 2, via: null };
onScreen.version += 1;
onScreen.updatedAt = at(88);
fixtures['quoted-onscreen'] = onScreen;

j.id = 'fx-paid';
j.chosenOptionId = 'wash-full';
j.pick.via = 'voice';
j.pick.heardTries = 1;
j.details.packageId = 'wash-full';
j.payment = { mode: 'full', amountPaise: j.options[1].payNowPaise, status: 'paid', ref: 'DEMO-UPI-7741' };
j.otp = { start: '4821' };
move(j, 'paid', 95, 'customer');
fixtures.paid = clone(j);

j.id = 'fx-dispatching';
j.dispatch = {
  wave: 1,
  startedAt: at(96),
  offers: [
    { id: 'of-1', partnerId: ravi.id, wave: 1, channel: 'push', sentAt: at(96), answer: null, answeredAt: null },
    { id: 'of-2', partnerId: kavya.id, wave: 1, channel: 'push', sentAt: at(96), answer: 'declined', answeredAt: at(104) },
    { id: 'of-3', partnerId: suresh.id, wave: 1, channel: 'push', sentAt: at(96), answer: null, answeredAt: null },
  ],
  assignedPartnerId: null,
  scoreBreakdown: null,
};
move(j, 'dispatching', 96, 'system');
fixtures.dispatching = clone(j);

j.id = 'fx-assigned';
j.dispatch.offers[0].answer = 'accepted';
j.dispatch.offers[0].answeredAt = at(109);
j.dispatch.offers[2].answer = 'accepted';
j.dispatch.offers[2].answeredAt = at(118);
j.dispatch.assignedPartnerId = ravi.id;
j.dispatch.scoreBreakdown = {
  [ravi.id]: { etaMin: 4, etaScore: 0.9, rating: ravi.rating, finishRate: ravi.finishRate, score: 0.9 },
  [suresh.id]: { etaMin: 12, etaScore: 0.7, rating: suresh.rating, finishRate: suresh.finishRate, score: 0.81 },
};
j.partner = partnerCard(ravi, 4, ravi.home.lat, ravi.home.lng);
move(j, 'assigned', 129, 'system');
fixtures.assigned = clone(j);

j.id = 'fx-en_route';
j.partner = partnerCard(ravi, 3, 12.9349, 77.6252);
move(j, 'en_route', 140, 'partner');
fixtures.en_route = clone(j);

j.id = 'fx-arrived';
j.partner = partnerCard(ravi, 0, HOME.lat, HOME.lng);
move(j, 'arrived', 380, 'partner');
fixtures.arrived = clone(j);

j.id = 'fx-started';
move(j, 'started', 420, 'partner');
fixtures.started = clone(j);

j.id = 'fx-completed';
move(j, 'completed', 4020, 'partner');
fixtures.completed = clone(j);

j.id = 'fx-rated';
j.rating = { stars: 5, note: 'Quick and clean', at: at(4100) };
move(j, 'rated', 4100, 'customer');
fixtures.rated = clone(j);

// Breakdown: the extra work found on the spot.
const city = carOf('honda-city', 'petrol', 2017);
j = base('extra_pending', 'breakdown', city);
j.details = { jobId: 'bd-jump', what: 'Car will not start, clicking sound' };
j.options = breakdownOption('bd-jump');
j.chosenOptionId = 'bd-jump';
j.pick = { onScreen: false, reason: null, shownAt: null, heardTries: 1, via: 'voice' };
j.payment = { mode: 'visit_fee', amountPaise: services.visitFeePaise, status: 'paid', ref: 'DEMO-UPI-7790' };
j.otp = { start: '1937' };
j.partner = partnerCard(ravi, 0, HOME.lat, HOME.lng);
j.dispatch = { wave: 1, startedAt: at(90), offers: [{ id: 'of-9', partnerId: ravi.id, wave: 1, channel: 'push', sentAt: at(90), answer: 'accepted', answeredAt: at(97) }], assignedPartnerId: ravi.id, scoreBreakdown: null };
for (const [s, t, by] of [['quoted', 60, 'agent'], ['paid', 80, 'customer'], ['dispatching', 90, 'system'], ['assigned', 120, 'system'], ['en_route', 130, 'partner'], ['arrived', 900, 'partner'], ['started', 930, 'partner'], ['extra_pending', 1200, 'partner']]) move(j, s, t, by);
j.extras = [{ id: 'ex-1', lines: [{ name: 'Battery terminal clamp', pricePaise: 35000 }, { name: 'Labour', pricePaise: 20000 }], status: 'pending' }];
fixtures.extra_pending = clone(j);

// Breakdown quote: one option.
j = base('breakdown-quoted', 'breakdown', city);
j.details = { jobId: 'bd-flat', what: 'Front left tyre is flat' };
j.options = breakdownOption('bd-flat');
move(j, 'quoted', 75, 'agent');
fixtures['breakdown-quoted'] = clone(j);

// Breakdown, not safe: flagged and handed to the desk.
j = base('flagged', 'breakdown', city, { location: { ...HOME, address: 'Outer Ring Road flyover, near Silk Board', landmark: 'On the flyover', accuracyM: 35 } });
j.safety = { asked: true, safe: false, notes: 'Caller says the car stopped on the flyover, traffic all around.' };
j.flags = [{ reason: 'safety', at: at(40) }];
fixtures.flagged = clone(j);

// Battery: three options, then nobody nearby has stock.
const creta = carOf('hyundai-creta', 'diesel', 2022);
j = base('battery-quoted', 'battery', creta);
j.details = { spec: '65Ah', tier: null, symptoms: 'Slow to start in the morning' };
j.options = batteryOptions(creta);
move(j, 'quoted', 80, 'agent');
fixtures['battery-quoted'] = clone(j);

j.id = 'fx-no_partner';
j.chosenOptionId = j.options[1].id;
j.details.tier = 'standard';
j.pick = { onScreen: false, reason: null, shownAt: null, heardTries: 1, via: 'voice' };
j.payment = { mode: 'full', amountPaise: j.options[1].payNowPaise, status: 'paid', ref: 'DEMO-UPI-7802' };
j.otp = { start: '6650' };
j.dispatch = {
  wave: 3,
  startedAt: at(101),
  offers: [
    { id: 'of-20', partnerId: 'p-manjunath', wave: 1, channel: 'push', sentAt: at(101), answer: 'timeout', answeredAt: at(146) },
    { id: 'of-21', partnerId: 'p-imran', wave: 2, channel: 'voice', sentAt: at(146), answer: 'declined', answeredAt: at(170), transcript: 'Out of 65Ah stock today.' },
    { id: 'of-22', partnerId: 'p-arjun', wave: 3, channel: 'voice', sentAt: at(206), answer: 'timeout', answeredAt: at(296) },
  ],
  assignedPartnerId: null,
  scoreBreakdown: null,
};
for (const [s, t, by] of [['paid', 100, 'customer'], ['dispatching', 101, 'system'], ['no_partner', 296, 'system']]) move(j, s, t, by);
j.flags = [{ reason: 'no_partner', at: at(296) }];
fixtures.no_partner = clone(j);

j.id = 'fx-refunded';
j.payment.status = 'refunded';
j.flags[0].resolvedAt = at(900);
move(j, 'refunded', 900, 'desk');
fixtures.refunded = clone(j);

// Wash cancelled by the customer before anyone was assigned.
j = clone(fixtures.paid);
j.id = 'fx-cancelled';
move(j, 'cancelled', 120, 'customer');
fixtures.cancelled = clone(j);

// A partner cancelled after accepting: back to dispatching, wave 2.
j = clone(fixtures.assigned);
j.id = 'fx-partner_cancelled';
move(j, 'partner_cancelled', 200, 'partner');
j.flags = [{ reason: 'partner_cancelled', at: at(200) }];
fixtures.partner_cancelled = clone(j);

/* ---------- write ---------- */

fs.mkdirSync(OUT, { recursive: true });
for (const f of fs.readdirSync(OUT)) if (f.endsWith('.json')) fs.unlinkSync(path.join(OUT, f));
for (const [name, job] of Object.entries(fixtures)) fs.writeFileSync(path.join(OUT, `${name}.json`), `${JSON.stringify(job, null, 2)}\n`);
fs.writeFileSync(path.join(OUT, 'index.json'), `${JSON.stringify(Object.keys(fixtures), null, 2)}\n`);
console.log(`Wrote ${Object.keys(fixtures).length} fixtures to ${path.relative(process.cwd(), OUT)}`);

module.exports = { washOptions, breakdownOption, batteryOptions };
