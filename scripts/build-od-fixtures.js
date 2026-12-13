'use strict';

/**
 * Writes contracts/fixtures/ondemand/<name>.json: one sample on-demand job in
 * each state of contracts/ondemand.md section 2, so the screens (customer,
 * desk) can be built before the jobs backend exists. Also writes
 * call-summaries.json: sample call summaries and lessons (contract section 10)
 * for the desk's voice learning page.
 *
 *   node scripts/build-od-fixtures.js
 *
 * Prices come from server/data/services.json, partners from partners.json.
 * The real quote logic belongs to server/ondemand/quote.js (workstream W1) and
 * the real dispatch to dispatch.js (W2); this file only needs enough of them
 * to make believable samples that follow the contract's rules.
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
const clone = (x) => JSON.parse(JSON.stringify(x));

/* ---------- distance and arrival time (contract section 4) ---------- */

const toRad = (d) => (d * Math.PI) / 180;
function km(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(s));
}
// Straight-line km x 1.4 road factor / 20 km/h, rounded up to minutes.
const etaMinFor = (k) => Math.ceil(((k * 1.4) / 20) * 60);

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

/* ---------- dispatch: waves as distance rings, the nearest free partner (contract section 4) ---------- */

const WAVES = [
  { n: 1, radiusKm: 3, size: 3 },
  { n: 2, radiusKm: 6, size: 5 },
  { n: 3, radiusKm: 10, size: 10 },
];
const ACCEPT_SEC = 6; // the nearest partner in a wave says yes
const EMPTY_WAVE_SEC = 9; // a wave with nobody in it

function candidates(job, exclude = []) {
  const spec = job.service === 'battery' ? job.details.spec : null;
  return partners
    .filter((p) => p.online && p.skills.includes(job.service) && (!spec || p.batteryStock.includes(spec)) && !exclude.includes(p.id))
    .map((p) => ({ p, km: km(job.location, p.home) }))
    .sort((a, b) => a.km - b.km);
}

/**
 * Runs the waves from `sec`. Returns { dispatch, picked, sec } where sec is when
 * it ended. sendOnly: stop once the first wave with anyone has sent its offers.
 */
function dispatchFrom(job, sec, { round = 1, exclude = [], sendOnly = false } = {}) {
  const list = candidates(job, exclude);
  const d = { rule: 'nearest', round, wave: 0, startedAt: at(sec), waves: [], offers: [], assignedPartnerId: null, excludedPartnerIds: exclude, scoreBreakdown: null };
  let t = sec;
  for (const w of WAVES) {
    const asked = list.filter((c) => c.km <= w.radiusKm).slice(0, w.size);
    const wave = { n: w.n, radiusKm: w.radiusKm, asked: asked.length, startedAt: at(t), endedAt: null };
    d.wave = w.n;
    d.waves.push(wave);
    for (const c of asked) d.offers.push({ id: `of-${round}-${w.n}-${c.p.id.slice(2)}`, partnerId: c.p.id, wave: w.n, channel: 'push', sentAt: at(t), answer: null, answeredAt: null });
    if (asked.length) {
      if (sendOnly) return { dispatch: d, picked: null, sec: t };
      t += ACCEPT_SEC;
      wave.endedAt = at(t);
      for (const o of d.offers) {
        o.answer = o.partnerId === asked[0].p.id ? 'accepted' : 'taken';
        o.answeredAt = at(t);
      }
      d.assignedPartnerId = asked[0].p.id;
      return { dispatch: d, picked: asked[0], sec: t };
    }
    t += EMPTY_WAVE_SEC;
    wave.endedAt = at(t);
  }
  return { dispatch: d, picked: null, sec: t };
}

/** The partner card the customer sees: no map, just who and when. */
function partnerCard(c, sec, { etaMin = etaMinFor(c.km), promisedEtaAt = null, lat = c.p.home.lat, lng = c.p.home.lng } = {}) {
  const etaAt = at(sec + etaMin * 60);
  return { id: c.p.id, firstName: c.p.firstName, rating: c.p.rating, km: Math.round(c.km * 10) / 10, etaMin, etaAt, promisedEtaAt: promisedEtaAt || etaAt, lat, lng };
}

/** CarFix calling the customer (contract section 9). */
const ring = (id, reasons, state, sec, { endSec = null, callId = null } = {}) => ({ id, reasons, state, at: at(sec), endedAt: endSec == null ? null : at(endSec), callId });

/* ---------- one job, moved along ---------- */

const HOME = { lat: 12.9345, lng: 77.6268, accuracyM: 18, address: '4th Cross, 6th Block, Koramangala', landmark: 'Near Sony World signal', via: 'web' };
// No partner with a 65Ah battery within 10 km of here: the no_partner sample.
const ECITY = { lat: 12.8452, lng: 77.6602, accuracyM: 22, address: 'Electronic City Phase 1', landmark: 'Near the main bus stop', via: 'web' };

const fixtures = {};

function base(id, service, car, extra = {}) {
  const callId = `call-fx-${id}`;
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
    dispatch: { rule: 'nearest', round: 0, wave: 0, startedAt: null, waves: [], offers: [], assignedPartnerId: null, excludedPartnerIds: [], scoreBreakdown: null },
    partner: null,
    rings: [],
    cancel: null,
    otp: { start: null },
    extras: [],
    flags: [],
    timeline: [{ state: 'draft', at: at(0), by: 'customer' }],
    callId,
    callIds: [callId],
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

/** A change that isn't a state change (a flag, a ring, a new arrival time). */
function touch(job, sec) {
  job.version += 1;
  job.updatedAt = at(sec);
  return job;
}

const named = (job, name) => Object.assign(job, { id: `fx-${name}` });

// Wash in Koramangala, from draft to done.
const swift = carOf('maruti-swift', 'petrol', 2019);
let j = base('draft', 'wash', swift);
fixtures.draft = clone(j);

j = clone(j);
named(j, 'quoted');
j.details = { packageId: null, when: 'now' };
j.options = washOptions(swift.segment);
move(j, 'quoted', 70, 'agent');
fixtures.quoted = clone(j);

// The same quote, sent to the screen: two picks the assistant couldn't understand.
const onScreen = named(clone(j), 'quoted-onscreen');
onScreen.pick = { onScreen: true, reason: 'not_understood', shownAt: at(88), heardTries: 2, via: null };
fixtures['quoted-onscreen'] = touch(onScreen, 88);

// The caller changed their mind before paying: nothing was charged.
const changedMind = named(clone(j), 'cancelled');
changedMind.cancel = { by: 'customer', via: 'voice', reason: 'changed_mind', at: at(90) };
fixtures.cancelled = move(changedMind, 'cancelled', 90, 'customer');

named(j, 'paid');
j.chosenOptionId = 'wash-full';
j.pick.via = 'voice';
j.pick.heardTries = 1;
j.details.packageId = 'wash-full';
j.payment = { mode: 'full', amountPaise: j.options[1].payNowPaise, status: 'paid', ref: 'DEMO-UPI-7741' };
move(j, 'paid', 95, 'customer');
fixtures.paid = clone(j);

const paidWash = clone(j);
named(j, 'dispatching');
j.dispatch = dispatchFrom(j, 96, { sendOnly: true }).dispatch;
move(j, 'dispatching', 96, 'system');
fixtures.dispatching = clone(j);

// The nearest free partner took it. The caller was still on the booking call,
// so the assistant said it there (no ring).
const first = dispatchFrom(paidWash, 96);
named(j, 'assigned');
j.dispatch = first.dispatch;
j.partner = partnerCard(first.picked, first.sec);
j.rings = [ring('rg-1', ['assigned'], 'spoken_in_call', first.sec, { endSec: first.sec, callId: j.callId })];
move(j, 'assigned', first.sec, 'system');
fixtures.assigned = clone(j);

// The same moment when the caller had already hung up: CarFix rings them.
const ringing = named(clone(j), 'assigned-ringing');
ringing.rings = [ring('rg-1', ['assigned'], 'ringing', first.sec)];
fixtures['assigned-ringing'] = ringing;

const promised = j.partner.promisedEtaAt;
named(j, 'en_route');
j.partner = partnerCard(first.picked, first.sec + 8, { etaMin: 2, promisedEtaAt: promised, lat: 12.9349, lng: 77.6252 });
move(j, 'en_route', first.sec + 8, 'partner');
fixtures.en_route = clone(j);
const enRoute = clone(j);

// Running late: the arrival time slipped 10+ minutes past the promise.
const late = named(clone(j), 'late');
late.partner = partnerCard(first.picked, 300, { etaMin: 17, promisedEtaAt: promised, lat: 12.9351, lng: 77.6249 });
late.flags = [{ reason: 'late', at: at(300) }];
late.rings.push(ring('rg-2', ['late'], 'ringing', 300));
fixtures.late = touch(late, 300);

named(j, 'arrived');
j.partner = partnerCard(first.picked, 230, { etaMin: 0, promisedEtaAt: promised, lat: HOME.lat, lng: HOME.lng });
move(j, 'arrived', 230, 'partner');
fixtures.arrived = clone(j);

// No OTP in this prototype: the partner starts once they're there.
named(j, 'started');
move(j, 'started', 260, 'partner');
fixtures.started = clone(j);

named(j, 'completed');
move(j, 'completed', 260 + 60 * 60, 'partner');
fixtures.completed = clone(j);

// Later (not in this prototype): rating.
named(j, 'rated');
j.rating = { stars: 5, note: 'Quick and clean', at: at(4000) };
move(j, 'rated', 4000, 'customer');
fixtures.rated = clone(j);

// The partner cancelled on the way: the job goes back to dispatching at once,
// without them. The caller hears it from a ring.
const pc = named(clone(enRoute), 'partner_cancelled');
pc.dispatch.excludedPartnerIds = [first.picked.p.id];
pc.flags = [{ reason: 'partner_cancelled', at: at(200) }];
pc.rings.push(ring('rg-2', ['partner_cancelled'], 'ringing', 200));
fixtures.partner_cancelled = move(pc, 'partner_cancelled', 200, 'partner');

// Breakdown in Koramangala.
const city = carOf('honda-city', 'petrol', 2017);
j = base('breakdown-quoted', 'breakdown', city);
j.details = { jobId: 'bd-flat', what: 'Front left tyre is flat' };
j.options = breakdownOption('bd-flat');
move(j, 'quoted', 75, 'agent');
fixtures['breakdown-quoted'] = clone(j);

// Breakdown, not safe: flagged and handed to a person on the desk.
j = base('flagged', 'breakdown', city, { location: { ...HOME, address: 'Outer Ring Road flyover, near Silk Board', landmark: 'On the flyover', accuracyM: 35 } });
j.safety = { asked: true, safe: false, notes: 'Caller says the car stopped on the flyover, traffic all around.' };
j.flags = [{ reason: 'safety', at: at(40) }, { reason: 'handover', at: at(42) }];
fixtures.flagged = touch(j, 42);

// Later (not in this prototype): extra work found on the spot.
j = base('extra_pending', 'breakdown', city);
j.details = { jobId: 'bd-jump', what: 'Car will not start, clicking sound' };
j.options = breakdownOption('bd-jump');
j.chosenOptionId = 'bd-jump';
j.pick = { onScreen: false, reason: null, shownAt: null, heardTries: 1, via: 'voice' };
j.payment = { mode: 'visit_fee', amountPaise: services.visitFeePaise, status: 'paid', ref: 'DEMO-UPI-7790' };
const bd = dispatchFrom(j, 90);
j.dispatch = bd.dispatch;
j.partner = partnerCard(bd.picked, 900, { etaMin: 0, promisedEtaAt: at(bd.sec + etaMinFor(bd.picked.km) * 60), lat: HOME.lat, lng: HOME.lng });
for (const [s, t, by] of [['quoted', 60, 'agent'], ['paid', 80, 'customer'], ['dispatching', 90, 'system'], ['assigned', bd.sec, 'system'], ['en_route', 130, 'partner'], ['arrived', 900, 'partner'], ['started', 930, 'partner'], ['extra_pending', 1200, 'partner']]) move(j, s, t, by);
j.extras = [{ id: 'ex-1', lines: [{ name: 'Battery terminal clamp', pricePaise: 35000 }, { name: 'Labour', pricePaise: 20000 }], status: 'pending' }];
fixtures.extra_pending = clone(j);

// Battery for a Creta in Electronic City: three brands, then nobody within 10 km has a 65Ah battery.
const creta = carOf('hyundai-creta', 'diesel', 2022);
j = base('battery-quoted', 'battery', creta, { location: ECITY });
j.details = { spec: '65Ah', tier: null, symptoms: 'Slow to start in the morning' };
j.options = batteryOptions(creta);
move(j, 'quoted', 80, 'agent');
fixtures['battery-quoted'] = clone(j);

named(j, 'no_partner');
j.chosenOptionId = j.options[1].id;
j.details.tier = 'standard';
j.pick = { onScreen: false, reason: null, shownAt: null, heardTries: 1, via: 'voice' };
j.payment = { mode: 'full', amountPaise: j.options[1].payNowPaise, status: 'paid', ref: 'DEMO-UPI-7802' };
const none = dispatchFrom(j, 101);
j.dispatch = none.dispatch;
for (const [s, t, by] of [['paid', 100, 'customer'], ['dispatching', 101, 'system'], ['no_partner', none.sec, 'system']]) move(j, s, t, by);
j.flags = [{ reason: 'no_partner', at: at(none.sec) }];
j.rings = [ring('rg-1', ['no_partner'], 'ringing', none.sec)];
fixtures.no_partner = clone(j);

// The caller answered the ring and chose a refund.
named(j, 'refunded');
const ringCall = 'call-fx-refunded-ring';
j.rings = [ring('rg-1', ['no_partner'], 'answered', none.sec, { endSec: none.sec + 45, callId: ringCall })];
j.callIds.push(ringCall);
j.cancel = { by: 'customer', via: 'voice', reason: 'no_partner', at: at(none.sec + 40) };
move(j, 'cancelled', none.sec + 40, 'customer');
j.payment.status = 'refunded';
j.flags[0].resolvedAt = at(none.sec + 41);
move(j, 'refunded', none.sec + 41, 'system');
fixtures.refunded = clone(j);

/* ---------- call summaries and lessons (contract section 10) ---------- */

const T_CALLS = Date.parse('2026-12-13T06:00:00Z');
const tc = (min, sec = 0) => new Date(T_CALLS + (min * 60 + sec) * 1000).toISOString();
const line = (who, text, en, lane = null) => (who === 'caller' ? { who, text, en, lane } : { who, text, en });

function summary(s) {
  const callerTurns = s.transcript.filter((l) => l.who === 'caller');
  const count = (lane) => callerTurns.filter((l) => l.lane === lane).length;
  return {
    callId: s.callId,
    jobId: s.jobId,
    service: s.service,
    lang: s.lang,
    kind: s.kind,
    ringReasons: s.ringReasons || null,
    startedAt: tc(s.min),
    endedAt: tc(s.min, s.seconds),
    seconds: s.seconds,
    outcome: s.outcome,
    turns: { caller: callerTurns.length, rules: count('rules'), claude: count('claude'), unclear: count(null) },
    fallbackReplies: s.fallbackReplies || 0,
    sayAgain: s.sayAgain || 0,
    silences: s.silences || 0,
    screenBackup: s.screenBackup || null,
    claudeTimeouts: s.claudeTimeouts || 0,
    sttFailures: s.sttFailures || 0,
    browserSpeech: Boolean(s.browserSpeech),
    reconnects: s.reconnects || 0,
    firstWordMs: s.firstWordMs,
    handover: s.handover || null,
    missed: callerTurns.filter((l) => l.lane === null).map((l) => ({ text: l.text, lang: s.lang, stage: s.missedStage || 'other', at: tc(s.min, 20) })),
    transcript: s.transcript,
  };
}

const summaries = [
  summary({
    callId: 'call-fx-draft', jobId: 'fx-assigned', service: 'wash', lang: 'en', kind: 'booking', min: 0, seconds: 96, outcome: 'paid',
    firstWordMs: { median: 820, p95: 1240 },
    transcript: [
      line('agent', 'Hi, this is CarFix. I can see your Swift. Is it a wash today?', null),
      line('caller', 'Yes, a wash please.', null, 'rules'),
      line('agent', 'Foam wash ₹299, about 30 minutes. Inside and outside ₹499, an hour. Or deep clean ₹1,299, two and a half hours. Which one?', null),
      line('caller', 'The second one.', null, 'rules'),
      line('agent', "Inside and outside, ₹499. Tap Pay on your screen when you're ready.", null),
      line('agent', "Booked. Ravi is on the way, about 2 minutes from you. You'll see it on your screen too.", null),
    ],
  }),
  summary({
    callId: 'call-od-sample-2', jobId: 'od-sample-2', service: 'battery', lang: 'hi', kind: 'booking', min: 12, seconds: 151, outcome: 'paid',
    screenBackup: 'not_understood', claudeTimeouts: 2, fallbackReplies: 1, missedStage: 'pick', firstWordMs: { median: 1900, p95: 3400 },
    transcript: [
      line('agent', 'नमस्ते, यह CarFix है। आपकी Creta की बैटरी बदलनी है?', 'Hello, this is CarFix. Is it a battery change for your Creta?'),
      line('caller', 'हाँ, गाड़ी स्टार्ट नहीं हो रही।', "Yes, the car isn't starting.", 'rules'),
      line('agent', 'Livguard ₹6,800, दो साल की वारंटी। Exide ₹7,800, तीन साल। Amaron ₹9,200, चार साल। पुरानी बैटरी के ₹1,000 कम कर दिए हैं, और फिटिंग शामिल है। कौन सी चाहिए?', 'Livguard ₹6,800, 2-year warranty. Exide ₹7,800, 3 years. Amaron ₹9,200, 4 years. That is after ₹1,000 off for the old battery, and fitting is included. Which one?'),
      line('caller', 'वो बीच वाली।', 'The middle one.', null),
      line('agent', 'माफ़ कीजिए, कौन सी? Livguard, Exide या Amaron?', 'Sorry, which one? Livguard, Exide or Amaron?'),
      line('caller', 'बीच वाली दे दो।', 'Give me the middle one.', null),
      line('agent', 'मैंने विकल्प आपकी स्क्रीन पर डाल दिए हैं। किसी एक पर टैप करें, या बस बता दें।', "I've put the options on your screen. Tap one, or just tell me."),
      line('screen', 'Tapped: Exide 65Ah, 3-year warranty', null),
      line('agent', 'Exide, ₹7,800. स्क्रीन पर Pay दबाइए।', 'Exide, ₹7,800. Press Pay on your screen.'),
    ],
  }),
  summary({
    callId: 'call-fx-flagged', jobId: 'fx-flagged', service: 'breakdown', lang: 'ta', kind: 'booking', min: 20, seconds: 34, outcome: 'handover',
    handover: { reason: 'safety' }, firstWordMs: { median: 700, p95: 900 },
    transcript: [
      line('agent', 'வணக்கம், இது CarFix. நீங்க பாதுகாப்பான இடத்துல இருக்கீங்களா?', 'Hello, this is CarFix. Are you somewhere safe?'),
      line('caller', 'இல்ல, flyover மேல வண்டி நின்னுடுச்சு.', 'No, the car stopped on the flyover.', 'rules'),
      line('agent', 'உங்களை எங்கள் குழுவில் ஒருவரிடம் இணைக்கிறேன். லைனிலேயே இருங்க.', "I'm connecting you to someone from our team. Stay on the line."),
    ],
  }),
  summary({
    callId: 'call-od-sample-4', jobId: 'od-sample-4', service: 'wash', lang: 'kn', kind: 'booking', min: 31, seconds: 74, outcome: 'dropped',
    screenBackup: 'weak_connection', sttFailures: 2, reconnects: 2, browserSpeech: true, firstWordMs: { median: 1100, p95: 2200 },
    transcript: [
      line('agent', 'ನಮಸ್ಕಾರ, ಇದು CarFix. ಇವತ್ತು ವಾಶ್ ಬೇಕಾ?', 'Hello, this is CarFix. Do you want a wash today?'),
      line('caller', 'ಹೌದು.', 'Yes.', 'rules'),
      line('agent', 'Foam wash ₹299, ಸುಮಾರು 30 ನಿಮಿಷ. Inside and outside ₹499, ಒಂದು ಗಂಟೆ. Deep clean ₹1,299, ಎರಡೂವರೆ ಗಂಟೆ. ಯಾವುದು ಬೇಕು?', 'Foam wash ₹299, about 30 minutes. Inside and outside ₹499, an hour. Deep clean ₹1,299, two and a half hours. Which one?'),
      line('agent', 'ಆಯ್ಕೆಗಳನ್ನು ನಿಮ್ಮ ಸ್ಕ್ರೀನ್‌ಗೆ ಕಳುಹಿಸಿದ್ದೇನೆ. ಒಂದನ್ನು ಟ್ಯಾಪ್ ಮಾಡಿ, ಅಥವಾ ಹೇಳಿ.', "I've sent the options to your screen. Tap one, or tell me."),
    ],
  }),
  summary({
    callId: 'call-od-sample-5', jobId: 'fx-en_route', service: 'wash', lang: 'te', kind: 'status', min: 40, seconds: 41, outcome: 'status_given',
    firstWordMs: { median: 2600, p95: 3100 },
    transcript: [
      line('agent', 'నమస్కారం, ఇది CarFix. Ravi దారిలో ఉన్నారు, సుమారు 2 నిమిషాల్లో వస్తారు.', 'Hello, this is CarFix. Ravi is on the way and will reach you in about 2 minutes.'),
      line('caller', 'ఇంకా ఎంత సేపు పడుతుంది?', 'How much longer will it take?', 'claude'),
      line('agent', 'సుమారు 2 నిమిషాలు.', 'About 2 minutes.'),
    ],
  }),
  summary({
    callId: 'call-fx-refunded-ring', jobId: 'fx-refunded', service: 'battery', lang: 'en', kind: 'ring', ringReasons: ['no_partner'], min: 52, seconds: 45, outcome: 'cancelled',
    firstWordMs: { median: 760, p95: 1010 },
    transcript: [
      line('agent', "Hi, this is CarFix about your battery. I'm sorry, no mechanic near you has that battery free right now. I can keep trying, or cancel and refund your ₹7,800. What would you like?", null),
      line('caller', 'Just refund it.', null, 'rules'),
      line('agent', 'Cancel the booking and refund ₹7,800?', null),
      line('caller', 'Yes.', null, 'rules'),
      line('agent', "Done. It's cancelled and ₹7,800 is on its way back to you. I'm sorry we couldn't help this time.", null),
    ],
  }),
  summary({
    callId: 'call-od-sample-7', jobId: 'od-sample-7', service: null, lang: 'en', kind: 'booking', min: 61, seconds: 38, outcome: 'handover',
    handover: { reason: 'out_of_scope' }, firstWordMs: { median: 1300, p95: 1700 },
    transcript: [
      line('agent', 'Hi, this is CarFix. I can see your City. Is it a wash, a breakdown or a battery today?', null),
      line('caller', "None of those, the AC isn't cooling.", null, 'claude'),
      line('agent', 'Right now I can book a wash, breakdown help or a battery. For the AC, someone from our team can help. Shall I connect you?', null),
      line('caller', 'Yes please.', null, 'rules'),
      line('agent', 'Connecting you now.', null),
    ],
  }),
  summary({
    callId: 'call-fx-partner_cancelled-ring', jobId: 'fx-partner_cancelled', service: 'wash', lang: 'en', kind: 'ring', ringReasons: ['partner_cancelled', 'assigned'], min: 70, seconds: 29, outcome: 'status_given',
    firstWordMs: { median: 690, p95: 880 },
    transcript: [
      line('agent', "Hi, this is CarFix. I'm sorry, Ravi had to cancel. The good news: Murali is already on the way, about 4 minutes from you.", null),
      line('caller', 'Okay, thanks.', null, 'rules'),
      line('agent', "You'll see Murali's name and time on your screen. If you need anything, tap Call CarFix.", null),
    ],
  }),
];

const lessons = [
  { id: 'ls-1', callId: 'call-od-sample-2', text: 'Add "बीच वाली" / "beech wali" ("the middle one") to the Hindi pick words for three options.', tag: 'rules_words', by: 'Meena', at: tc(90), fixed: false },
  { id: 'ls-2', callId: 'call-od-sample-5', text: 'Answer "how much longer" from the job with the rules, without waiting for Claude.', tag: 'speed', by: 'Meena', at: tc(92), fixed: false },
];

/* ---------- write ---------- */

fs.mkdirSync(OUT, { recursive: true });
for (const f of fs.readdirSync(OUT)) if (f.endsWith('.json')) fs.unlinkSync(path.join(OUT, f));
for (const [name, job] of Object.entries(fixtures)) fs.writeFileSync(path.join(OUT, `${name}.json`), `${JSON.stringify(job, null, 2)}\n`);
fs.writeFileSync(path.join(OUT, 'index.json'), `${JSON.stringify(Object.keys(fixtures), null, 2)}\n`);
fs.writeFileSync(path.join(OUT, 'call-summaries.json'), `${JSON.stringify({ summaries, lessons }, null, 2)}\n`);
console.log(`Wrote ${Object.keys(fixtures).length} fixtures and ${summaries.length} call summaries to ${path.relative(process.cwd(), OUT)}`);

module.exports = { washOptions, breakdownOption, batteryOptions, km, etaMinFor };
