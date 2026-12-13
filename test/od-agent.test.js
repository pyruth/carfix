'use strict';

// On-demand voice agent (W3): an in-memory backend that follows the
// on-demand contract (sections 2, 7 and 11; the same results as W1's jobs.js),
// and a text call against the on-demand agent.

process.env.ANTHROPIC_API_KEY = '';
process.env.SARVAM_API_KEY = '';
process.env.DATABASE_FILE = ':memory:';
process.env.SUPABASE_URL = '';
process.env.SUPABASE_SECRET_KEY = '';
process.env.SUPABASE_PUBLISHABLE_KEY = '';

const events = require('../server/ondemand/events');
const fixtures = require('../server/ondemand/fixtures');
const client = require('../server/ondemand/agent-client');
const { createAgent } = require('../server/ondemand/agent');
const services = require('../server/data/services.json');
const { partners } = require('../server/data/partners.json');

const clone = (x) => JSON.parse(JSON.stringify(x));
const iso = () => new Date().toISOString();
const SAME = Symbol('same');

function fakeBackend() {
  const jobs = new Map();
  const done = new Map();
  const calls = [];
  let n = 0;

  const publish = (job) => events.publish({ type: 'job.updated', jobId: job.id, data: { job: clone(job) } });
  function change(opId, jobId, fn) {
    if (opId && done.has(opId)) return clone(done.get(opId));
    const job = jobs.get(jobId);
    if (!job) return { ok: false, error: 'not_found', what: 'job' };
    const out = fn(job);
    if (out && out.ok === false) return out;
    if (out === SAME) return { ok: true, job: clone(job) };
    job.version += 1;
    job.updatedAt = iso();
    const r = { ok: true, job: clone(job), ...(out || {}) };
    if (opId) done.set(opId, r);
    publish(job);
    return r;
  }
  const enter = (job, state, by = 'system') => {
    job.state = state;
    job.timeline.push({ state, at: iso(), by });
  };
  const addFlag = (job, reason) => {
    if (job.flags.some((f) => f.reason === reason && !f.resolvedAt)) return false;
    job.flags.push({ reason, at: iso() });
    return true;
  };
  const partnerOf = (id, etaMin = 12) => {
    const p = partners.find((x) => x.id === id);
    const etaAt = new Date(Date.now() + etaMin * 60000).toISOString();
    return { id, firstName: p.firstName, rating: p.rating, km: 2.1, etaMin, etaAt, promisedEtaAt: etaAt, lat: p.home.lat, lng: p.home.lng };
  };

  function options(job) {
    const seg = (job.car && job.car.segment) || 'hatchback';
    if (job.service === 'wash') {
      return services.services.wash.packages.map((p) => ({ id: p.id, title: p.name, lines: [{ name: p.name, pricePaise: p.price[seg] }], totalPaise: p.price[seg], payNowPaise: p.price[seg], note: `About ${p.minutes} minutes` }));
    }
    if (job.service === 'battery') {
      const b = services.services.battery;
      const spec = b.fitment[`${job.car.carId}|${job.car.fuel}`] || b.segmentSpec[seg];
      return b.tiers.map((tier) => {
        const { brand, warrantyYears } = b.brands[tier];
        const total = b.specs[spec][tier] - b.oldBatteryCreditPaise;
        return { id: `bat-${spec}-${tier}`, title: `${brand} ${spec}, ${warrantyYears}-year warranty`, brand, warrantyYears, tier, lines: [], totalPaise: total, payNowPaise: total, note: 'Fitting included; we take the old battery' };
      });
    }
    const j = services.services.breakdown.jobs.find((x) => x.id === (job.details && job.details.jobId)) || services.services.breakdown.jobs.find((x) => x.id === 'bd-check');
    return [{ id: j.id, title: j.name, lines: [], totalPaise: j.price, payNowPaise: services.visitFeePaise }];
  }

  const api = {
    calls,
    jobs,
    /** A job from a fixture, with a fresh id. */
    seed(name, patch = {}) {
      const job = { ...clone(fixtures.get(name)), ...clone(patch) };
      job.id = `job-${++n}-${Date.now().toString(36)}`;
      job.flags = (job.flags || []).map((f) => (typeof f === 'string' ? { reason: f, at: iso() } : f));
      jobs.set(job.id, job);
      return job.id;
    },
    job: (id) => clone(jobs.get(id)),
    get: (id) => (jobs.has(id) ? clone(jobs.get(id)) : null),
    update({ opId, jobId, expectedVersion, ...facts }) {
      return change(opId, jobId, (job) => {
        if (expectedVersion != null && expectedVersion !== job.version) return { ok: false, error: 'stale_version', current: { version: job.version } };
        if (facts.service) job.service = facts.service;
        if (facts.car) job.car = { ...job.car, ...facts.car };
        if (facts.safety) {
          job.safety = { ...job.safety, ...facts.safety };
          if (job.safety.safe === false) addFlag(job, 'safety');
        }
        if (facts.details) job.details = { ...job.details, ...facts.details };
        if (facts.pick) job.pick = { ...job.pick, ...facts.pick };
        return undefined;
      });
    },
    quote({ opId, jobId }) {
      return change(opId, jobId, (job) => {
        if (!['draft', 'quoted'].includes(job.state)) return { ok: false, error: 'not_allowed' };
        if (job.service === 'breakdown' && job.safety.safe === false) return { ok: false, error: 'not_allowed', reason: 'safety' };
        if (Math.abs(job.location.lat - 12.9716) > 0.3) return { ok: false, error: 'not_allowed', reason: 'out_of_area' };
        job.options = options(job);
        if (job.chosenOptionId && !job.options.some((o) => o.id === job.chosenOptionId)) job.chosenOptionId = null;
        if (job.state === 'draft') enter(job, 'quoted', 'agent');
        return undefined;
      });
    },
    choose({ opId, jobId, optionId, via }) {
      return change(opId, jobId, (job) => {
        if (job.state !== 'quoted') return { ok: false, error: 'not_allowed' };
        if (!job.options.some((o) => o.id === optionId)) return { ok: false, error: 'invalid' };
        if (job.chosenOptionId === optionId) return SAME;
        job.chosenOptionId = optionId;
        job.pick.via = via;
        return undefined;
      });
    },
    showOptions({ opId, jobId, reason }) {
      return change(opId, jobId, (job) => {
        if (job.pick.onScreen) return SAME;
        job.pick = { ...job.pick, onScreen: true, reason, shownAt: iso() };
        return undefined;
      });
    },
    flag({ opId, jobId, reason }) {
      return change(opId, jobId, (job) => (addFlag(job, reason) ? undefined : SAME));
    },
    handover({ opId, jobId }) {
      return api.flag({ opId, jobId, reason: 'handover' });
    },
    cancel({ opId, jobId, reason }) {
      const job = jobs.get(jobId);
      if (['cancelled', 'refunded'].includes(job.state)) return { ok: true, job: clone(job), already: true };
      if (['arrived', 'started', 'completed'].includes(job.state)) return { ok: false, error: 'not_allowed', allowedActions: ['handover'] };
      return change(opId, jobId, (j) => {
        if (['assigned', 'en_route', 'partner_cancelled'].includes(j.state)) addFlag(j, 'cancelled_after_assign');
        j.cancel = { by: 'customer', via: 'voice', reason, at: iso() };
        enter(j, 'cancelled', 'customer');
        if (j.payment.status === 'paid') {
          j.payment.status = 'refunded';
          enter(j, 'refunded', 'system');
        }
        return undefined;
      });
    },
    addCall({ jobId, callId }) {
      return change(null, jobId, (job) => {
        if (job.callIds.includes(callId)) return SAME;
        job.callIds.push(callId);
        const answered = [...job.rings].reverse().find((r) => r.state === 'answered' && !r.callId);
        if (answered) answered.callId = callId;
        return undefined;
      });
    },
    ring({ opId, jobId, reason }) {
      return change(opId, jobId, (job) => {
        const open = job.rings.find((r) => r.state === 'ringing');
        if (open) {
          if (open.reasons.includes(reason)) return SAME;
          open.reasons.push(reason);
          return { ringId: open.id };
        }
        const id = `rg-${job.rings.length + 1}`;
        job.rings.push({ id, reasons: [reason], state: 'ringing', at: iso(), endedAt: null, callId: null });
        return { ringId: id };
      });
    },
    endRing({ opId, jobId, ringId, state, callId }) {
      return change(opId, jobId, (job) => {
        const r = job.rings.find((x) => x.id === ringId);
        if (!r || r.state !== 'ringing') return { ok: false, error: 'not_allowed' };
        r.state = state;
        if (state !== 'answered') r.endedAt = iso();
        if (callId) r.callId = callId;
        return undefined;
      });
    },
    answerRing: ({ jobId, ringId }) => api.endRing({ jobId, ringId, state: 'answered' }),
    keepTrying({ opId, jobId }) {
      return change(opId, jobId, (job) => {
        if (job.state !== 'no_partner' || job.dispatch.round >= 3) return { ok: false, error: 'not_allowed' };
        job.dispatch.round += 1;
        enter(job, 'dispatching');
        return undefined;
      });
    },

    /* the screen, dispatch and the simulated partner */
    pay(jobId, result = 'success') {
      return change(null, jobId, (job) => {
        if (result === 'fail') {
          job.payment.status = 'failed';
          job.payment.failures = (job.payment.failures || 0) + 1;
          if (job.payment.failures >= 2) addFlag(job, 'payment_failed');
          return undefined;
        }
        const o = job.options.find((x) => x.id === job.chosenOptionId);
        job.payment = { ...job.payment, status: 'paid', amountPaise: o.payNowPaise, ref: 'DEMO-UPI-1' };
        enter(job, 'paid', 'customer');
        return undefined;
      });
    },
    move(jobId, to, patch = {}) {
      return change(null, jobId, (job) => {
        Object.assign(job, clone(patch));
        enter(job, to);
        return undefined;
      });
    },
    assign(jobId, partnerId = 'p-ravi', etaMin = 12) {
      return api.move(jobId, 'assigned', { partner: partnerOf(partnerId, etaMin) });
    },
    late(jobId, etaMin = 9) {
      return change(null, jobId, (job) => {
        addFlag(job, 'late');
        job.partner = { ...job.partner, etaMin };
        return undefined;
      });
    },
    tap(jobId, optionId) {
      return fns.choose({ jobId, optionId, via: 'screen' });
    },
    partnerCancelThenAssign(jobId, nextId = 'p-murali', etaMin = 4) {
      const job = jobs.get(jobId);
      api.move(jobId, 'partner_cancelled');
      api.move(jobId, 'dispatching', { partner: null, dispatch: { ...job.dispatch, round: job.dispatch.round + 1, excludedPartnerIds: [job.partner.id] } });
      return api.assign(jobId, nextId, etaMin);
    },
  };
  // Every command the agent sends is recorded (a tap from the screen is not).
  const fns = { choose: api.choose };
  for (const name of ['update', 'quote', 'choose', 'showOptions', 'flag', 'handover', 'cancel', 'addCall', 'ring', 'endRing', 'keepTrying']) {
    const fn = api[name];
    api[name] = (args) => {
      calls.push({ fn: name, args: clone(args) });
      return fn(args);
    };
  }
  return api;
}

let callN = 0;
const settle = (ms = 15) => new Promise((r) => setTimeout(r, ms));

/** A text call against the on-demand agent, with every action and the published summary recorded. */
function textCall(jobId, { lang = 'en', reader = null, assignWaitMs = 60, modelTimeoutMs, fillAfterMs = 0, fillAgainMs = 0 } = {}) {
  const actions = [];
  const summaries = [];
  callN += 1;
  const callId = `call-od-${callN}-${Date.now().toString(36)}`;
  const agent = createAgent({
    callId,
    session: { lang, jobId },
    emit: (a) => actions.push(a),
    reader,
    assignWaitMs,
    modelTimeoutMs,
    fillAfterMs,
    fillAgainMs,
    publish: (e) => {
      summaries.push(e);
      return events.publish(e);
    },
  });
  const sayText = (a) => a.clauses.map((c) => c.text).join(' ');
  const says = () => actions.filter((a) => a.type === 'say').map(sayText);
  return {
    callId,
    agent,
    actions,
    summaries,
    says,
    last: () => says().slice(-1)[0] || '',
    start: async () => {
      await agent.start();
      await settle();
    },
    say: async (text) => {
      await agent.onFinal({ text });
      await settle();
    },
    silence: async (level) => {
      await agent.onSilence(level);
      await settle();
    },
    ended: () => actions.find((a) => a.type === 'ended') || null,
    handoff: () => actions.find((a) => a.type === 'handoff') || null,
    summary: () => (summaries[0] ? summaries[0].data : null),
  };
}


/* ---------- the tests ---------- */

const test = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../server/rules');
const ring = require('../server/ondemand/ring');
const P = require('../server/ondemand/agent-phrases');
const { pickIndex } = require('../server/ondemand/agent');

const hi = (key, params) => P.line('hi', key, params).text;
const en = (key, params) => P.line('en', key, params).text;
const has = (said, part) => assert.ok(said.includes(part), `expected "${part}" in: ${said}`);

let fake;
test.beforeEach(() => {
  ring.reset();
  fake = fakeBackend();
  client.useBackend(fake);
});
test.after(() => {
  ring.reset();
  client.useBackend(null);
});

const sent = (name) => fake.calls.filter((c) => c.fn === name);

test('the rules read a pick: ordinals, names, brands, prices, cheapest; English and Hindi, English numbers inside Hindi', () => {
  const wash = fixtures.get('quoted').options;
  const bat = fixtures.get('battery-quoted').options;
  const pick = (text, options) => pickIndex(rules.normalize(text), text, options, { question: rules.isQuestion(text) });
  assert.equal(pick('the second one', wash), 1);
  assert.equal(pick('दूसरा वाला', wash), 1);
  assert.equal(pick('second wala', wash), 1);
  assert.equal(pick('दो नंबर', wash), 1);
  assert.equal(pick('inside and outside please', wash), 1);
  assert.equal(pick('deep clean', wash), 2);
  assert.equal(pick('the 499 one', wash), 1);
  assert.equal(pick('1299 वाला', wash), 2);
  assert.equal(pick('the 1,299 one', wash), 2);
  assert.equal(pick('cheapest', wash), 0);
  assert.equal(pick('सबसे सस्ता', wash), 0);
  assert.equal(pick('Exide', bat), 1);
  assert.equal(pick('अमरोन वाली', bat), 2);
  assert.equal(pick('the best one', bat), 2);
  assert.equal(pick('बीच वाली', bat), 1);
  assert.equal(pick('number 3', bat), 2);
  assert.equal(pick('6800 wali', bat), 0);
  assert.equal(pick('which is the cheapest?', bat), null, 'a question is not a pick');
  assert.equal(pick('yes do it', wash), null, '"do" alone is English');
  assert.equal(pick('hmm let me think', bat), null);
});

/* ----- booking ----- */

test('wash books in English: the options with prices, "the second one", Tap Pay, then the mechanic found in the call', async () => {
  const id = fake.seed('draft');
  const call = textCall(id, { assignWaitMs: 3000 });
  await call.start();
  assert.equal(call.last(), `${en('greet')} ${en('forCar', { car: 'Swift' })} ${en('askWhen')}`);
  await call.say('Now please');
  const options = call.last();
  for (const part of ['Foam wash ₹299', 'Inside and outside ₹499', 'deep clean ₹1,299', 'Which one?']) has(options, part);
  assert.equal(fake.job(id).details.when, 'now');
  await call.say('the second one');
  has(call.last(), '₹499');
  has(call.last(), 'Tap Pay on your screen');
  let job = fake.job(id);
  assert.equal(job.chosenOptionId, 'wash-full');
  assert.equal(job.pick.via, 'voice');
  fake.pay(id);
  await settle();
  assert.equal(call.last(), en('booked'));
  fake.assign(id, 'p-ravi', 12);
  await settle();
  has(call.last(), 'Ravi is on the way, about 12 minutes from you');
  has(call.last(), 'Goodbye');
  assert.equal(call.ended().reason, 'booked');
  job = fake.job(id);
  assert.deepEqual(
    job.rings.map((r) => [r.reasons.join(), r.state, r.callId]),
    [['assigned', 'spoken_in_call', call.callId]],
    'the news was said in the call, so nothing rings',
  );
  const s = await call.agent.finished;
  assert.equal(s.outcome, 'paid');
  assert.equal(s.kind, 'booking');
  assert.equal(s.service, 'wash');
});

test('after paying (the default): "searching for mechanics near you", then the call ends; the news rings later', async () => {
  for (const lang of ['en', 'ta']) {
    const id = fake.seed('draft');
    const call = textCall(id, { lang, assignWaitMs: 0 });
    await call.start();
    await call.say(lang === 'ta' ? 'இப்பவே' : 'Now please');
    await call.say(lang === 'ta' ? 'ரெண்டாவது' : 'the second one');
    fake.pay(id);
    await settle(120);
    const said = P.line(lang, 'bookedSearching').text;
    has(call.last(), said);
    has(call.last(), P.line(lang, 'goodbye').text);
    assert.equal(call.ended().reason, 'booked', `${lang}: the call ends straight after "searching"`);
    const s = await call.agent.finished;
    assert.equal(s.outcome, 'paid');
    fake.assign(id, 'p-ravi', 12);
    await settle();
    assert.ok(!fake.job(id).rings.some((r) => r.state === 'spoken_in_call'), `${lang}: the call is over, so the news is not "said in the call"`);
  }
});

test('"How much?" before choosing reads the prices; at Pay it gives the chosen one\'s price (English and Tamil)', async () => {
  let id = fake.seed('draft');
  let call = textCall(id);
  await call.start();
  await call.say('Now please');
  await call.say('how much is it?');
  for (const part of ['₹299', '₹499', '₹1,299']) has(call.last(), part);
  await call.say('the second one');
  await call.say('sorry, how much?');
  has(call.last(), '₹499, all included');
  has(call.last(), 'Tap Pay');
  await call.say('how much time will it take?');
  assert.ok(!call.last().includes('all included'), '"how much time" is not a price question');

  id = fake.seed('draft');
  call = textCall(id, { lang: 'ta' });
  await call.start();
  await call.say('இப்பவே');
  await call.say('ரெண்டாவது');
  await call.say('எவ்வளவு?');
  has(call.last(), '₹499');
  has(call.last(), 'Pay');
});

test('Kannada and Telugu calls run in English (three languages only)', async () => {
  const id = fake.seed('draft');
  const call = textCall(id, { lang: 'kn' });
  await call.start();
  has(call.last(), en('greet'));
});

/** Dispatch's free-partner list for availability() (agent-client): `free` partners, the nearest `km` away. */
function freePartners(free, km = 0.3) {
  fake.WAVES = [{ radiusKm: 3 }, { radiusKm: 6 }, { radiusKm: 10 }];
  fake.candidates = async () => partners.slice(0, free).map((p, i) => ({ p, km: km + i }));
}
const ta = (key, params) => P.line('ta', key, params).text;

test('"is someone free now?" is answered, never skipped: the 13 Dec Tamil call, replayed', async () => {
  freePartners(2, 0.3);
  const id = fake.seed('draft');
  const call = textCall(id, { lang: 'ta' });
  await call.start();
  // Asked as the answer to "now or later?": it is now, and who's free comes before the options.
  await call.say('இப்பவே இருக்கா அவைலபிள்?');
  assert.equal(fake.job(id).details.when, 'now');
  const options = call.last();
  assert.ok(options.startsWith(ta('availYes', { min: 2 })), options);
  has(options, 'Deep clean');
  // Asked again while picking: answered again, then "which one?".
  await call.say('கிளீன் பண்ணுவான், பட் அவைலபிள் இருக்கா இப்போ?');
  assert.equal(call.last(), `${ta('availYes', { min: 2 })} ${ta('whichOne')}`);
  await call.say('டீப் கிளீன், டீப் கிளீன்.');
  assert.equal(fake.job(id).chosenOptionId, 'wash-deep');
  // At the Pay step: the answer, then "Tap Pay", not the pick line again.
  await call.say('நான் வந்து அவைலபிலிட்டி இருக்குமான்னு கேட்டேன், ஆனா நீ அதுக்குன்னு சொல்லவே இல்லை.');
  assert.equal(call.last(), `${ta('availYes', { min: 2 })} ${ta('payWhenReady')}`);
  // Not understood at the Pay step: sorry and what you can say, then a person on offer. Never the same line twice.
  await call.say('கிரிக்கெட் மேட்ச் பார்த்தீங்களா');
  assert.equal(call.last(), ta('payUnclear'));
  await call.say('கிரிக்கெட் மேட்ச் பார்த்தீங்களா');
  assert.equal(call.last(), ta('payUnclearAgain'));
  const said = call.says();
  for (let i = 1; i < said.length; i += 1) assert.notEqual(said[i], said[i - 1], 'the agent never says the same thing twice in a row');
  fake.pay(id);
  await settle();
  assert.equal(call.last(), ta('booked'));
  await settle(120);
  const s = await call.agent.finished;
  assert.equal(s.outcome, 'paid');
  assert.ok(s.transcript.some((t) => t.who === 'caller' && /is someone free/.test(t.gloss || t.en || '')) || s.turns.rules >= 3);
});

test('"anyone free?" in English: asked before the service, no one free, no pin yet', async () => {
  // Asked at the first question: CarFix says it will check, asks what's needed, and answers with the options.
  freePartners(1, 4.2);
  let id = fake.seed('draft', { service: null });
  let call = textCall(id);
  await call.start();
  await call.say('Is anyone free right now?');
  assert.equal(call.last(), `${en('availCheckFirst')} ${en('askService', { car: 'Swift' })}`);
  await call.say('A car wash');
  assert.equal(call.last(), en('askWhen'));
  await call.say('now');
  assert.ok(call.last().startsWith(en('availYes', { min: 18 })), call.last());

  // No one free within the last wave: sorry, and what happens if they book anyway.
  freePartners(0);
  id = fake.seed('draft');
  call = textCall(id);
  await call.start();
  await call.say('now');
  await call.say('How soon can someone come?');
  assert.equal(call.last(), `${en('availNo')} ${en('whichOne')}`);

  // A typed address with no pin: no guess.
  freePartners(3);
  id = fake.seed('draft', { location: { address: '4th Cross, Koramangala', via: 'web' } });
  fake.jobs.get(id).location = { address: '4th Cross, Koramangala', via: 'web', lat: 12.9345 };
  call = textCall(id);
  await call.start();
  await call.say('now');
  await call.say('is someone available?');
  assert.equal(call.last(), `${en('availNoPin')} ${en('whichOne')}`);
});

test('no sticker: the caller names the car, never "sedan or SUV"; the list, then Claude, then once more, then a person', async () => {
  // A car the rules know: its size comes from the list, and the price follows it.
  let id = fake.seed('draft', { car: null });
  let call = textCall(id);
  await call.start();
  has(call.last(), en('askCar'));
  await call.say('Honda City');
  assert.equal(fake.job(id).car.segment, 'sedan');
  assert.equal(call.last(), en('askWhen'));
  await call.say('now');
  has(call.last(), '₹349');

  // Not in the list: Claude names it and gives the size.
  const asked = [];
  const reader = { read: async () => null, carSize: async (text) => (asked.push(text), { name: 'Citroen Basalt', segment: 'suv' }) };
  id = fake.seed('draft', { car: null });
  call = textCall(id, { reader });
  await call.start();
  await call.say('citroen basalt');
  assert.deepEqual(asked, ['citroen basalt']);
  assert.deepEqual(fake.job(id).car, { name: 'Citroen Basalt', segment: 'suv' });
  assert.equal(call.last(), en('askWhen'));

  // Nobody can tell: once more with examples, then a person. Never a made-up size.
  id = fake.seed('draft', { car: null });
  call = textCall(id);
  await call.start();
  await call.say('my car');
  assert.equal(call.last(), en('askCarAgain'));
  assert.ok(!fake.job(id).car || !fake.job(id).car.segment);
  await call.say('the blue one');
  assert.equal(call.last(), en('carUnknown'));
  assert.ok(call.handoff());
});

test('a slow reply gets "one moment", then "still checking", and the reply carries on the same generation', async () => {
  const VP = require('../server/voice/prompts');
  const slow = { read: async () => null, carSize: () => new Promise((r) => setTimeout(() => r({ name: 'Citroen Basalt', segment: 'suv' }), 160)) };
  const id = fake.seed('draft', { car: null });
  const call = textCall(id, { lang: 'ta', reader: slow, fillAfterMs: 30, fillAgainMs: 60 });
  await call.start();
  const from = call.actions.length;
  await call.say('citroen basalt');
  await settle(250);
  const said = call.actions.slice(from).filter((a) => a.type === 'say');
  assert.equal(said.length, 3, 'a filler, a "still checking", then the reply');
  assert.equal(said[0].promptId, 'v1.thinking_ack');
  assert.ok(['filler_1', 'filler_2', 'filler_3', 'filler_4'].some((k) => VP.text(k, 'ta') === said[0].clauses[0].text));
  assert.equal(said[1].clauses[0].text, VP.text('still_1', 'ta'));
  assert.equal(said[2].clauses[0].text, ta('askWhen'));
  assert.deepEqual(said.map((a) => a.genId), [said[0].genId, said[0].genId, said[0].genId], 'one generation: the reply never cuts the filler off');
  assert.deepEqual(said.map((a) => a.clauses[0].clauseId), [0, 1, 2]);

  // A quick reply: no filler at all.
  const id2 = fake.seed('draft', { car: null });
  const quick = textCall(id2, { lang: 'en', reader: { read: async () => null, carSize: async () => ({ name: 'Citroen Basalt', segment: 'suv' }) }, fillAfterMs: 100 });
  await quick.start();
  await quick.say('citroen basalt');
  await settle(150);
  assert.ok(!quick.actions.some((a) => a.promptId === 'v1.thinking_ack'));
});

test('wash books in Hindi, and with no mechanic in time the call ends with "taking a little longer"', async () => {
  const id = fake.seed('draft');
  const call = textCall(id, { lang: 'hi', assignWaitMs: 40 });
  await call.start();
  await call.say('अभी');
  for (const part of ['₹299', '₹499', '₹1,299']) has(call.last(), part);
  await call.say('दूसरा वाला');
  has(call.last(), '₹499');
  assert.equal(fake.job(id).chosenOptionId, 'wash-full');
  fake.pay(id);
  await settle(120);
  has(call.last(), hi('takingLonger'));
  assert.equal(call.ended().reason, 'booked');
  const s = await call.agent.finished;
  assert.equal(s.outcome, 'paid');
  assert.equal(s.lang, 'hi');
  for (const t of s.transcript.filter((x) => x.who === 'caller')) assert.ok(t.en, `an English line under "${t.text}"`);
  for (const t of s.transcript.filter((x) => x.who === 'agent')) assert.ok(t.en, 'agent lines carry English too');
});

test('battery books: the service asked when the QR gave none, brands, warranties, "fitting included", picked by brand', async () => {
  const id = fake.seed('draft', { service: null });
  const call = textCall(id);
  await call.start();
  has(call.last(), en('askService', { car: 'Swift' }));
  await call.say('I need a new battery');
  assert.equal(call.last(), en('askSymptoms'), 'the fuel is known from the QR, so the symptoms come next');
  await call.say('It just clicks in the morning');
  const options = call.last();
  for (const part of ['Livguard ₹3,800 with a 2-year warranty', 'Exide ₹4,400 with 3 years', 'Amaron ₹5,400 with 4 years', '₹1,000 off for your old battery', 'fitting is included']) has(options, part);
  await call.say('Exide please');
  has(call.last(), 'Exide, ₹4,400');
  has(call.last(), 'Tap Pay on your screen');
  assert.equal(fake.job(id).chosenOptionId, 'bat-35Ah-standard');
  fake.pay(id);
  await settle();
  assert.equal(call.last(), en('booked'));
  await call.agent.end('hangup');
  assert.equal((await call.agent.finished).outcome, 'paid');
});

test('breakdown books in English: the safety question first, the kind, one price and the visit fee', async () => {
  const id = fake.seed('draft', { service: 'breakdown' });
  const call = textCall(id);
  await call.start();
  assert.equal(call.last(), `${en('greet')} ${en('askSafety')}`);
  await call.say('Yes, I am safe');
  assert.equal(call.last(), en('askBreakdown'));
  assert.equal(sent('quote').length, 0);
  await call.say('I have a flat tyre');
  has(call.last(), 'Fitting your spare is ₹399. You pay the ₹199 visit fee now.');
  await call.say('yes book it');
  has(call.last(), '₹199');
  has(call.last(), 'Tap Pay on your screen');
  const job = fake.job(id);
  assert.equal(job.chosenOptionId, 'bd-flat');
  assert.equal(job.safety.safe, true);
  fake.pay(id);
  await settle();
  assert.equal(call.last(), en('booked'));
});

test('breakdown books in Hindi', async () => {
  const id = fake.seed('draft', { service: 'breakdown' });
  const call = textCall(id, { lang: 'hi' });
  await call.start();
  has(call.last(), hi('askSafety'));
  await call.say('हाँ, सुरक्षित हूँ');
  assert.equal(call.last(), hi('askBreakdown'));
  await call.say('टायर पंक्चर हो गया');
  has(call.last(), '₹399');
  has(call.last(), '₹199');
  await call.say('हाँ');
  has(call.last(), '₹199');
  assert.equal(fake.job(id).chosenOptionId, 'bd-flat');
});

test('not safe: a person at once (emergency), the safety flag, and never a quote or a booking (English and Hindi)', async () => {
  for (const [lang, said] of [
    ['en', 'No, I am stuck on the flyover'],
    ['hi', 'नहीं, मैं हाईवे पर हूँ'],
  ]) {
    const id = fake.seed('draft', { service: 'breakdown' });
    const call = textCall(id, { lang });
    await call.start();
    await call.say(said);
    const h = call.handoff();
    assert.ok(h, `${lang}: handed over`);
    assert.equal(h.ticket.kind, 'emergency');
    assert.equal(h.ticket.urgent, true);
    assert.equal(h.ticket.packet.reason, 'safety');
    assert.equal(call.last(), P.line(lang, 'unsafe').text);
    const job = fake.job(id);
    assert.equal(job.state, 'draft');
    assert.equal(job.safety.safe, false);
    assert.deepEqual(job.flags.map((f) => f.reason).sort(), ['handover', 'safety']);
    await call.say('hello?');
    assert.equal(sent('quote').length + sent('choose').length, 0, 'never quoted or booked');
    await call.agent.end('hangup');
    const s = await call.agent.finished;
    assert.equal(s.outcome, 'handover');
    assert.deepEqual(s.handover, { reason: 'safety' });
  }
});

/* ----- picking ----- */

test('picks in Hindi from a battery quote: brands stay in English, prices from paise, "सबसे सस्ता"', async () => {
  const id = fake.seed('battery-quoted');
  const call = textCall(id, { lang: 'hi' });
  await call.start();
  for (const part of ['Livguard', 'Exide', 'Amaron', '₹6,800', '₹7,800', '₹9,200']) has(call.last(), part);
  await call.say('सबसे सस्ता वाला');
  has(call.last(), 'Livguard');
  has(call.last(), '₹6,800');
  assert.equal(fake.job(id).chosenOptionId, 'bat-65Ah-budget');
});

test('picks by price and by "cheapest" in English', async () => {
  let id = fake.seed('quoted');
  let call = textCall(id);
  await call.start();
  await call.say('the 1,299 one');
  assert.equal(fake.job(id).chosenOptionId, 'wash-deep');
  has(call.last(), '₹1,299');
  id = fake.seed('quoted');
  call = textCall(id);
  await call.start();
  await call.say('just the cheapest');
  assert.equal(fake.job(id).chosenOptionId, 'wash-foam');
  has(call.last(), '₹299');
});

test('say that again reads every option again; changing your mind moves the pick', async () => {
  const id = fake.seed('quoted');
  const call = textCall(id);
  await call.start();
  const first = call.last();
  await call.say('Sorry, say that again?');
  assert.equal(call.last(), P.readOptions('en', fake.job(id)).text);
  assert.ok(first.endsWith(call.last()));
  await call.say('the first one');
  assert.equal(fake.job(id).chosenOptionId, 'wash-foam');
  await call.say('Actually, make it the deep clean');
  assert.equal(fake.job(id).chosenOptionId, 'wash-deep');
  has(call.last(), '₹1,299');
  await call.agent.end('hangup');
  const s = await call.agent.finished;
  assert.equal(s.sayAgain, 1);
  assert.equal(s.outcome, 'picked_not_paid');
});

test('two picks nobody understood: the options go on the screen, the call keeps listening, a tap moves on to payment (Hindi)', async () => {
  const id = fake.seed('quoted');
  const call = textCall(id, { lang: 'hi' });
  await call.start();
  await call.say('हम्म सोच रहा हूँ');
  has(call.last(), hi('whichOneSorry', { names: P.joinOr('hi', fake.job(id).options.map(P.optionName)) }).split('?')[0]);
  assert.equal(sent('showOptions').length, 0);
  await call.say('पता नहीं यार');
  assert.equal(call.last(), hi('onScreen'));
  assert.deepEqual(sent('showOptions').map((c) => c.args.reason), ['not_understood']);
  assert.equal(fake.job(id).pick.onScreen, true);
  assert.equal(fake.job(id).pick.heardTries, 2);
  fake.tap(id, 'wash-deep');
  await settle();
  has(call.last(), '₹1,299');
  assert.equal(call.agent.inspect().stage, 'pay');
  fake.pay(id);
  await settle();
  assert.equal(call.last(), hi('booked'));
  await call.agent.end('hangup');
  const s = await call.agent.finished;
  assert.equal(s.screenBackup, 'not_understood');
  assert.equal(s.missed.length, 2);
  assert.ok(s.missed.every((m) => m.stage === 'pick' && m.lang === 'hi'));
  assert.ok(s.transcript.some((t) => t.who === 'screen' && /Deep clean/.test(t.text)));
  assert.equal(s.turns.unclear, 2);
});

test('silence twice while picking: the options go on the screen, and a spoken pick still works', async () => {
  const id = fake.seed('quoted');
  const call = textCall(id);
  await call.start();
  await call.silence(1);
  has(call.last(), en('areYouThere'));
  await call.silence(2);
  assert.equal(call.last(), en('onScreen'));
  assert.equal(fake.job(id).pick.reason, 'silence');
  await call.say('deep clean');
  assert.equal(fake.job(id).chosenOptionId, 'wash-deep');
  await call.agent.end('hangup');
  const s = await call.agent.finished;
  assert.equal(s.screenBackup, 'silence');
  assert.equal(s.silences, 2);
});

test('asking for the screen, or speech to text failing, puts the options on the screen', async () => {
  let id = fake.seed('quoted');
  let call = textCall(id);
  await call.start();
  await call.say('can you show me on the screen');
  assert.equal(call.last(), en('onScreen'));
  assert.equal(fake.job(id).pick.reason, 'asked');
  id = fake.seed('quoted');
  call = textCall(id);
  await call.start();
  await call.agent.onSttFailure({ fatal: false });
  await settle();
  assert.equal(fake.job(id).pick.reason, 'weak_connection');
  await call.agent.end('connection_lost');
  const s = await call.agent.finished;
  assert.equal(s.sttFailures, 1);
  assert.equal(s.outcome, 'dropped');
});

test('Claude reads only what the rules miss, and a slow answer is dropped after the time limit', async () => {
  const seen = [];
  const reader = {
    read: async (turn) => {
      seen.push(turn.text);
      return { intent: 'pick', option: 3, en: 'the one that takes longest' };
    },
  };
  let id = fake.seed('quoted');
  let call = textCall(id, { reader });
  await call.start();
  await call.say('the second one');
  assert.deepEqual(seen, [], 'the rules understood it');
  await call.say('hmm no, the one that takes longest');
  assert.deepEqual(seen, ['hmm no, the one that takes longest']);
  assert.equal(fake.job(id).chosenOptionId, 'wash-deep');
  await call.agent.end('hangup');
  let s = await call.agent.finished;
  assert.deepEqual(s.turns, { caller: 2, rules: 1, claude: 1, unclear: 0 });

  id = fake.seed('quoted');
  call = textCall(id, { reader: { read: () => new Promise(() => {}) }, modelTimeoutMs: 30 });
  await call.start();
  await call.say('hmm the one that takes longest');
  has(call.last(), 'Sorry, which one?');
  await call.agent.end('hangup');
  s = await call.agent.finished;
  assert.equal(s.claudeTimeouts, 1);
  assert.equal(s.fallbackReplies, 1);
});

/* ----- payment ----- */

test('payment fails, the caller tries again, and it is booked', async () => {
  const id = fake.seed('breakdown-quoted');
  const call = textCall(id);
  await call.start();
  await call.say('yes please');
  has(call.last(), 'Tap Pay on your screen');
  fake.pay(id, 'fail');
  await settle();
  assert.equal(call.last(), en('paymentFailed'));
  await call.say('yes');
  assert.equal(call.last(), en('payAgain'));
  fake.pay(id);
  await settle();
  assert.equal(call.last(), en('booked'));
  assert.equal(call.handoff(), null);
});

test('payment fails twice: sorry, the flag, and a person', async () => {
  const id = fake.seed('breakdown-quoted');
  const call = textCall(id);
  await call.start();
  await call.say('yes');
  fake.pay(id, 'fail');
  await settle();
  await call.say('haan');
  fake.pay(id, 'fail');
  await settle();
  assert.equal(call.last(), en('paymentFailedTwice'));
  assert.equal(call.handoff().ticket.packet.reason, 'payment_failed');
  assert.ok(fake.job(id).flags.some((f) => f.reason === 'payment_failed'));
  await call.agent.end('hangup');
  assert.equal((await call.agent.finished).outcome, 'handover');
});

/* ----- status calls ----- */

test('a status call in English: the news in one sentence, how long, call the mechanic (a person instead), goodbye', async () => {
  const id = fake.seed('en_route');
  const call = textCall(id);
  await call.start();
  assert.equal(call.last(), `${en('greet')} Ravi is on the way, about 2 minutes from you, by 10:33 am. ${en('howHelp')}`);
  await call.say('How long will it take?');
  assert.equal(call.last(), 'Ravi is on the way, about 2 minutes from you, by 10:33 am.');
  await call.say('Can I call the mechanic?');
  assert.equal(call.last(), en('callMechanic', { name: 'Ravi' }));
  await call.say('no thanks');
  has(call.last(), 'Goodbye');
  const s = await call.agent.finished;
  assert.equal(s.kind, 'status');
  assert.equal(s.outcome, 'status_given');
  assert.equal(sent('cancel').length, 0);
});

test('a status call in Hindi: still finding, the refund question, a person on request', async () => {
  const id = fake.seed('dispatching');
  const call = textCall(id, { lang: 'hi' });
  await call.start();
  assert.equal(call.last(), `${hi('greet')} ${hi('statusFinding')} ${hi('howHelp')}`);
  await call.say('रिफंड का क्या हुआ?');
  assert.equal(call.last(), hi('refundNone'));
  await call.say('नहीं');
  assert.equal(call.last(), hi('anythingElse'));
  await call.say('किसी इंसान से बात करनी है');
  const h = call.handoff();
  assert.ok(h, 'handed over to a person');
  assert.equal(h.ticket.kind, 'wants_human');
  assert.ok(fake.job(id).flags.some((f) => f.reason === 'handover'));
});

/* ----- cancel ----- */

test('cancel before paying: confirmed, nothing charged', async () => {
  const id = fake.seed('quoted');
  const call = textCall(id);
  await call.start();
  await call.say('cancel it');
  assert.equal(call.last(), en('cancelConfirmFree', { service: 'wash' }));
  await call.say('yes');
  has(call.last(), en('cancelledFree'));
  assert.equal(fake.job(id).state, 'cancelled');
  assert.equal((await call.agent.finished).outcome, 'cancelled');
});

test('cancel while finding a mechanic (Hindi): the amount in the question, then refunded', async () => {
  const id = fake.seed('dispatching');
  const call = textCall(id, { lang: 'hi' });
  await call.start();
  await call.say('कैंसिल कर दो');
  assert.equal(call.last(), hi('cancelConfirmPaid', { service: P.serviceWord('hi', 'wash'), amount: '₹499' }));
  await call.say('हाँ');
  has(call.last(), hi('cancelledRefund', { amount: '₹499' }));
  assert.equal(fake.job(id).state, 'refunded');
  assert.equal(sent('cancel')[0].args.reason, 'changed_mind');
});

test('cancel with the mechanic on the way: the name and the amount, and "no" keeps the booking', async () => {
  const id = fake.seed('en_route');
  const call = textCall(id);
  await call.start();
  await call.say('I want to cancel');
  assert.equal(call.last(), en('cancelConfirmAssigned', { name: 'Ravi', service: 'wash', amount: '₹499' }));
  await call.say('no');
  assert.equal(call.last(), `${en('cancelKept')} ${en('anythingElse')}`);
  assert.equal(fake.job(id).state, 'en_route');
  assert.equal(sent('cancel').length, 0);
});

test('cancel once the mechanic has arrived: a person, never a cancel', async () => {
  const id = fake.seed('arrived');
  const call = textCall(id);
  await call.start();
  await call.say('cancel please');
  assert.equal(call.last(), en('cancelWithYou', { name: 'Ravi' }));
  assert.equal(call.handoff().ticket.packet.reason, 'cancel_after_arrival');
  assert.equal(sent('cancel').length, 0);
});

/* ----- rings ----- */

/** A paid job that dispatch found nobody for: ring.js rings, the customer answers. */
async function answeredNoPartnerRing() {
  const id = fake.seed('dispatching');
  ring.attach({ missedAfterMs: 5000 });
  fake.move(id, 'no_partner');
  await settle();
  const r = fake.job(id).rings.find((x) => x.state === 'ringing');
  assert.ok(r, 'ring.js rang');
  assert.deepEqual(r.reasons, ['no_partner']);
  fake.answerRing({ jobId: id, ringId: r.id });
  await settle();
  assert.equal(fake.job(id).rings.length, 1, 'answering does not start another ring');
  return id;
}

test('a no_partner ring, answered: sorry, keep trying or a refund; "keep trying"', async () => {
  const id = await answeredNoPartnerRing();
  const call = textCall(id);
  await call.start();
  assert.equal(call.last(), `${en('greet')} ${en('newsNoPartner', { amount: '₹499' })}`);
  await call.say('Please keep trying');
  assert.equal(call.last(), `${en('keepTrying')} ${en('goodbye')}`);
  const job = fake.job(id);
  assert.equal(job.state, 'dispatching');
  assert.equal(job.dispatch.round, 2);
  assert.equal(job.rings[0].callId, call.callId, 'addCall put the call on the answered ring');
  const s = await call.agent.finished;
  assert.equal(s.kind, 'ring');
  assert.deepEqual(s.ringReasons, ['no_partner']);
  assert.equal(s.outcome, 'keep_trying');
});

test('a no_partner ring in Hindi: "पैसे वापस" cancels and refunds', async () => {
  const id = await answeredNoPartnerRing();
  const call = textCall(id, { lang: 'hi' });
  await call.start();
  has(call.last(), hi('newsNoPartner', { amount: '₹499' }));
  await call.say('नहीं, पैसे वापस कर दो');
  has(call.last(), hi('cancelledRefund', { amount: '₹499' }));
  assert.equal(fake.job(id).state, 'refunded');
  assert.equal(sent('cancel')[0].args.reason, 'no_partner');
  assert.equal((await call.agent.finished).outcome, 'cancelled');
});

test('a ring nobody answers is marked missed after the wait, and one ring at a time', async () => {
  const id = fake.seed('dispatching');
  ring.attach({ missedAfterMs: 30 });
  fake.move(id, 'no_partner');
  await settle(5);
  fake.late(id); // not on the way: no late news, and no second ring
  await settle(80);
  const rings = fake.job(id).rings;
  assert.equal(rings.length, 1);
  assert.equal(rings[0].state, 'missed');
});

test('a partner-cancelled ring: the opening names who cancelled and the new mechanic on the way', async () => {
  const id = fake.seed('assigned');
  ring.attach({ missedAfterMs: 5000 });
  fake.move(id, 'partner_cancelled');
  await settle(5);
  const dispatch = fake.job(id).dispatch;
  fake.move(id, 'dispatching', { partner: null, dispatch: { ...dispatch, round: 2, excludedPartnerIds: ['p-ravi'] } });
  await settle(5);
  fake.assign(id, 'p-murali', 4);
  await settle(5);
  let job = fake.job(id);
  const r = job.rings.find((x) => x.state === 'ringing');
  assert.deepEqual(r.reasons, ['partner_cancelled', 'assigned'], 'one ring carries both');
  fake.answerRing({ jobId: id, ringId: r.id });
  await settle();
  assert.equal(fake.job(id).rings.filter((x) => x.state === 'ringing').length, 0, 'answering does not ring again');
  const call = textCall(id);
  await call.start();
  assert.equal(
    call.last(),
    `${en('greet')} ${en('newsPartnerCancelledShort', { name: 'Ravi' })} ${en('newsAssignedAfterCancel', { name: 'Murali', min: 4 })} ${en('howHelp')}`,
  );
  await call.say("that's all, thanks");
  job = fake.job(id);
  assert.equal(job.rings.filter((x) => x.state === 'ringing').length, 0);
  const s = await call.agent.finished;
  assert.equal(s.kind, 'ring');
  assert.deepEqual(s.ringReasons, ['partner_cancelled', 'assigned']);
  assert.equal(s.outcome, 'status_given');
});

test('news during an open call is said in the call, not rung; after the call, news rings', async () => {
  const id = fake.seed('dispatching');
  ring.attach({ missedAfterMs: 5000 });
  const call = textCall(id);
  await call.start();
  assert.equal(call.last(), `${en('greet')} ${en('statusFinding')} ${en('howHelp')}`);
  fake.assign(id, 'p-ravi', 12);
  await settle();
  assert.equal(call.last(), `${en('newsAssigned', { name: 'Ravi', min: 12 })} ${en('anythingElse')}`);
  let job = fake.job(id);
  assert.deepEqual(
    job.rings.map((r) => [r.reasons.join(), r.state, r.callId]),
    [['assigned', 'spoken_in_call', call.callId]],
  );
  await call.say('no, thank you');
  assert.ok(call.ended());
  fake.late(id);
  await settle();
  job = fake.job(id);
  const r = job.rings.find((x) => x.state === 'ringing');
  assert.ok(r, 'the call is over, so the late news rings');
  assert.deepEqual(r.reasons, ['late']);
});

test('a late ring answered: sorry, the new minutes, a choice; waiting keeps the booking', async () => {
  const id = fake.seed('en_route');
  ring.attach({ missedAfterMs: 5000 });
  fake.late(id, 9);
  await settle();
  const r = fake.job(id).rings.find((x) => x.state === 'ringing');
  assert.deepEqual(r.reasons, ['late']);
  fake.answerRing({ jobId: id, ringId: r.id });
  await settle();
  const call = textCall(id);
  await call.start();
  assert.equal(call.last(), `${en('greet')} ${en('newsLate', { name: 'Ravi', min: 9 })}`);
  await call.say("It's fine, I'll wait");
  assert.equal(call.last(), `${en('waitOk', { name: 'Ravi' })} ${en('anythingElse')}`);
  assert.equal(fake.job(id).state, 'en_route');
});

/* ----- call.summary ----- */

test('call.summary: exactly one per call, with the section 10 fields, for a booking', async () => {
  const id = fake.seed('quoted');
  const call = textCall(id);
  await call.start();
  call.agent.onTiming({ callId: call.callId, turnSeq: 1, spans: { totalMs: 900 } });
  call.agent.onTiming({ callId: call.callId, turnSeq: 2, spans: { totalMs: 1300 } });
  await call.say('the 499 one');
  fake.pay(id);
  await settle();
  await call.agent.end('hangup');
  await call.agent.end('hangup');
  assert.equal(call.summaries.length, 1);
  const e = call.summaries[0];
  assert.equal(e.type, 'call.summary');
  assert.equal(e.jobId, id);
  const s = e.data;
  for (const k of ['callId', 'jobId', 'service', 'lang', 'kind', 'ringReasons', 'startedAt', 'endedAt', 'seconds', 'outcome', 'turns', 'fallbackReplies', 'sayAgain', 'silences', 'screenBackup', 'firstWordMs', 'claudeTimeouts', 'sttFailures', 'browserSpeech', 'reconnects', 'handover', 'missed', 'transcript']) {
    assert.ok(k in s, `summary has ${k}`);
  }
  assert.equal(s.outcome, 'paid');
  assert.deepEqual(s.turns, { caller: 1, rules: 1, claude: 0, unclear: 0 });
  assert.deepEqual(s.firstWordMs, { median: 900, p95: 1300 });
  assert.equal(events.history({ jobId: id, types: ['call.summary'] }).length, 1, 'saved for the desk');
});

test('call.summary for a status call, and for a dropped call (once, even when ended twice)', async () => {
  let id = fake.seed('en_route');
  let call = textCall(id, { lang: 'hi' });
  await call.start();
  await call.say('कितनी देर लगेगी?');
  await call.say('धन्यवाद');
  let s = await call.agent.finished;
  assert.equal(s.kind, 'status');
  assert.equal(s.outcome, 'status_given');
  assert.ok(s.transcript.filter((t) => t.who === 'caller').every((t) => t.en && !('gloss' in t)));

  id = fake.seed('quoted');
  call = textCall(id);
  await call.start();
  await call.say('umm I am not really sure about this');
  await Promise.all([call.agent.end('connection_lost'), call.agent.end('connection_lost')]);
  assert.equal(call.summaries.length, 1);
  s = call.summaries[0].data;
  assert.equal(s.outcome, 'dropped');
  assert.equal(s.missed.length, 1);
  assert.equal(s.missed[0].stage, 'pick');
  assert.ok(Number.isFinite(s.firstWordMs.median), 'the agent measures its own first word on a text call');
});

/* ----- through the voice socket ----- */

test('through the voice socket: a session with mode "ondemand" and a jobId reaches this agent, and hanging up publishes the summary', async () => {
  const h = require('./voice-helpers');
  const id = fake.seed('quoted');
  const srv = await h.voiceServer({ mouth: h.fakeMouth() });
  try {
    const c = await h.callIn(srv.url(h.customerToken({ sub: 'anon-od-socket', mode: 'ondemand', jobId: id })));
    const greet = await c.json('say');
    has(greet.clauses.map((x) => x.text).join(' '), 'Foam wash ₹299');
    c.send({ type: 'text', text: 'the second one' });
    const picked = await c.json('say', (m) => m.promptId === 'picked_pay');
    has(picked.clauses.map((x) => x.text).join(' '), '₹499');
    assert.equal(fake.job(id).chosenOptionId, 'wash-full');
    c.send({ type: 'hangup' });
    await h.until(() => events.history({ jobId: id, types: ['call.summary'] }).length === 1, 3000);
    const s = events.history({ jobId: id, types: ['call.summary'] })[0].data;
    assert.equal(s.outcome, 'picked_not_paid');
    assert.equal(s.turns.rules, 1);
  } finally {
    await srv.close();
  }
});
