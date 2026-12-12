'use strict';

// The conversation gaps the owner found on the live call (December 2026), items A to G:
// Bengaluru only, "I don't know my car", two cars, "why this price", changing what was
// said, "anything else?" before goodbye, and "Okay, one moment." while Claude thinks.
// Rules only (keys blank), plus a stand-in Claude where Claude's part matters.
// Many calls here ask the stand-in Claude: lift the daily AI-call limits for this file.
process.env.DAILY_AI_CALL_LIMIT = '100000';
process.env.DAILY_AI_CALLS_PER_VISITOR = '100000';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { call, bookings, play, customer, booked } = require('./helpers');
const config = require('../server/config');
const brain = require('../server/brain');
const rules = require('../server/rules');
const pricing = require('../server/pricing');
const { PHRASES } = require('../server/phrases');
const { createCallConductor } = require('../server/voice/call-conductor');

const blank = {
  language: 'en', emergency: false, complaint: false, wants_human: false, frustrated: false, repeat: false, job_codes: [],
  confidence: 'low', follow_up_question: null, likely_causes: null, problem_summary: null, car: null, area: null,
  choice: null, yes_no: null, handoff_note: null, intent: 'answer', faq: null, time_day: null, time_part: null, problems: [],
};

/** A stand-in Claude: answers in order (the last one again when they run out), counting requests. */
function fakeClaude(replies) {
  const requests = [];
  const queue = [...replies];
  brain.setClient({
    beta: {
      messages: {
        create: async (params) => {
          requests.push(params);
          const next = queue.length > 1 ? queue.shift() : queue[0] || blank;
          return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(next) }] };
        },
      },
    },
  });
  return requests;
}

/** Run `fn` with Claude switched on (a stand-in client), then off again. */
async function withClaude(fn) {
  const saved = { enabled: config.claudeEnabled, key: config.anthropicKey };
  config.claudeEnabled = true;
  config.anthropicKey = 'test-key';
  try {
    return await fn();
  } finally {
    config.claudeEnabled = saved.enabled;
    config.anthropicKey = saved.key;
    brain.setClient(null);
  }
}

const say = (r) => r.say;
const turn = (r, text) => call.handleTurn(r.callId, text);

/* ---------- A. Bengaluru only ---------- */

test('A: the greeting and the area question name Bengaluru, in all five languages', async () => {
  const r = await play('en', ['my brakes are squeaking', 'Swift']);
  assert.equal(call.startCall({ lang: 'en' }).say, "Hello, this is CarFix. We're currently available in Bengaluru. What is the problem with your car?");
  assert.equal(r.say, 'Got it, Maruti Swift. Which area in Bengaluru is the car in?');
  const city = { hi: 'बेंगलुरु', kn: 'ಬೆಂಗಳೂರು', ta: 'பெங்களூரு', te: 'బెంగళూరు' };
  for (const [lang, name] of Object.entries(city)) {
    assert.ok(call.startCall({ lang }).say.includes(name), `${lang} greeting`);
    const q = await play(lang, ['AC not cooling', 'Swift']);
    assert.equal(q.agent.step, 'area', lang);
    assert.ok(q.say.includes(name), `${lang} area question: ${q.say}`);
  }
});

test('A: another catalogue city is recognised but not served: told so, saved, anything else, then goodbye', async () => {
  const before = bookings.notServiceableList().length;
  const r = await play('en', ['my brakes are squeaking', 'Swift', 'Anna Nagar Chennai']);
  assert.equal(r.agent.status, 'in_progress');
  assert.equal(r.agent.step, 'anythingElse');
  assert.equal(r.agent.offer, null, 'no price and no time for a city we do not book in');
  assert.equal(r.agent.area.city, 'Chennai');
  assert.equal(
    r.say,
    'Sorry, CarFix is only in Bengaluru for now. I have saved your details, and we will message you when we start in your city. Is there anything else I can help you with?',
  );
  const list = bookings.notServiceableList();
  assert.equal(list.length, before + 1);
  assert.equal(list[0].city, 'Anna Nagar, Chennai');
  // A question is answered, then the same question; "no" ends the call as not served.
  const q = await turn(r, 'how long does a repair take?');
  assert.match(q.say, /one to two hours.*Is there anything else I can help you with\?$/);
  const bye = await turn(r, 'no');
  assert.equal(bye.agent.status, 'not_served');
  assert.equal(bye.say, 'Thank you for calling CarFix. Goodbye.');
  assert.equal(bookings.notServiceableList().length, before + 1, 'saved once');
  // In Hindi too, and a city that is not in the catalogue at all.
  const hi = await play('hi', ['ब्रेक से आवाज़ आ रही है', 'होंडा सिटी', 'करोल बाग, दिल्ली']);
  assert.match(hi.say, /^माफ़ कीजिए, CarFix अभी सिर्फ़ बेंगलुरु में है।/);
  const lucknow = await play('en', ['AC not cooling', 'Swift', 'Gomti Nagar, Lucknow']);
  assert.equal(lucknow.agent.step, 'anythingElse');
  // "Oh, it is in Koramangala now": the price after all (E: the place can change at any point).
  const moved = await turn(lucknow, 'actually the car is in Koramangala');
  assert.equal(moved.agent.step, 'choose');
  assert.equal(moved.agent.area.city, 'Bengaluru');
});

test('A: an area we do not know is taken as Bengaluru; a returning caller is not asked about a place in another city', async () => {
  const r = await play('en', ['AC not cooling', 'Swift', 'Kengeri']);
  assert.equal(r.agent.step, 'choose');
  assert.equal(r.agent.area.name, 'Kengeri');
  assert.equal(r.agent.area.city, 'Bengaluru');
  // lastArea in Chennai from before Bengaluru-only: asked for the area instead.
  const c = customer('bengaluru');
  bookings.rememberArea(c.customer.id, { name: 'Anna Nagar', zone: 'west', city: 'chennai' });
  const again = await play('en', ['AC not cooling', 'Swift'], { customer: bookings.publicCustomer(bookings.getCustomer(c.customer.id)) });
  assert.equal(again.agent.step, 'area');
});

test('A: bookings refuse other cities; sign-up treats them as "another city"', () => {
  assert.equal(bookings.findSlot({ city: 'chennai' }), null);
  assert.ok(bookings.findSlot({ city: 'bengaluru' }));
  const slot = bookings.findSlot({ city: 'bengaluru' });
  const made = bookings.createBooking({ source: 'app', codes: ['AC-SVC'], car: { name: 'Swift', segment: 'hatchback' }, city: 'chennai', area: { name: 'T Nagar' }, slot });
  assert.deepEqual(made, { error: 'not_served' });
  const signed = bookings.signUp({ phone: '9811100001', city: 'chennai' });
  assert.equal(signed.notServed, true);
  assert.equal(signed.customer.city, null);
  assert.equal(signed.customer.otherCity, 'Chennai');
  assert.deepEqual(pricing.servedCities(), ['bengaluru']);
});

test('A: CARFIX_SERVICE_CITIES sets the cities (default bengaluru; unknown ids ignored)', () => {
  const read = (value) =>
    JSON.parse(
      execFileSync(process.execPath, ['-e', 'const p=require("./server/pricing");console.log(JSON.stringify(p.servedCities()))'], {
        cwd: require('node:path').join(__dirname, '..'),
        env: { ...process.env, CARFIX_SERVICE_CITIES: value },
      }).toString(),
    );
  assert.deepEqual(read(''), ['bengaluru']);
  assert.deepEqual(read('bengaluru, chennai'), ['bengaluru', 'chennai']);
  assert.deepEqual(read('atlantis'), ['bengaluru']);
});

/* ---------- B. "I don't know my car" ---------- */

test('B: not knowing the car asks the size once; not knowing again is a typical car, never the same question', async () => {
  const r = await play('en', ['my brakes are squeaking', 'I have no idea which car it is']);
  assert.equal(r.agent.step, 'carSize');
  assert.equal(r.say, 'No problem. Is it a small car, a sedan, or an SUV?');
  const again = await turn(r, "I don't know the model");
  assert.equal(again.agent.step, 'area');
  assert.equal(again.say, 'No problem, I will give the price for a typical car. Which area in Bengaluru is the car in? For example, Koramangala or Whitefield.');
  assert.deepEqual(again.agent.car, { name: 'Not given', segment: 'hatchback', known: false, given: false });
  const quoted = await turn(r, 'Koramangala');
  assert.equal(quoted.agent.step, 'choose');
  const done = await turn(r, 'yes');
  assert.equal(bookings.getBooking(done.agent.booking.id).car.name, 'Not given');
});

test('B: a size answer sets the price; "not sure" and the size together skip the question', async () => {
  const typical = await play('en', ['my brakes are squeaking', 'no idea', 'not sure', 'Koramangala']);
  const suv = await play('en', ['my brakes are squeaking', 'no idea', 'a big SUV', 'Koramangala']);
  assert.equal(suv.agent.car.segment, 'suv');
  assert.equal(suv.agent.car.given, false);
  assert.ok(suv.agent.offer.low > typical.agent.offer.low, 'an SUV costs more than a typical car');
  const direct = await play('en', ['my brakes are squeaking', "don't know the model, it's a sedan"]);
  assert.equal(direct.agent.step, 'area');
  assert.equal(direct.agent.car.segment, 'sedan');
  assert.match(direct.say, /^Okay, a sedan\. Which area in Bengaluru/);
});

test('B: not knowing, in five languages and in English letters', async () => {
  for (const [lang, line] of [
    ['hi', 'पता नहीं'], ['hi', 'pata nahi'], ['kn', 'ಗೊತ್ತಿಲ್ಲ'], ['kn', 'gottilla'], ['ta', 'தெரியாது'], ['ta', 'theriyadhu'], ['te', 'తెలియదు'], ['te', 'teliyadu'], ['en', 'not sure'],
  ]) {
    const r = await play(lang, ['AC not cooling', line]);
    assert.equal(r.agent.step, 'carSize', `${lang}: ${line}`);
  }
  for (const [line, size] of [['chhoti gaadi', 'hatchback'], ['small car', 'hatchback'], ['sedan', 'sedan'], ['SUV', 'suv'], ['ಸಣ್ಣ ಕಾರು', 'hatchback'], ['பெரிய கார்', 'suv'], ['పెద్ద కారు', 'suv']]) {
    assert.equal(rules.detectCarSize(rules.normalize(line)), size, line);
  }
});

test('B: not knowing the area asks for a landmark once, then Bengaluru and the exact spot on the booking page', async () => {
  const r = await play('en', ['AC not cooling', 'Swift', "I don't know the area"]);
  assert.equal(r.agent.step, 'landmark');
  assert.equal(r.say, 'No problem. Is there a landmark or a main road near the car?');
  const none = await turn(r, 'no idea');
  assert.equal(none.agent.step, 'choose');
  assert.match(none.say, /^No problem\. You can add the exact spot on the booking page\. AC service usually costs/);
  assert.equal(none.agent.area.given, false);
  assert.equal(none.agent.area.city, 'Bengaluru');
  const mark = await play('en', ['AC not cooling', 'Swift', 'not sure', 'near Forum mall']);
  assert.equal(mark.agent.step, 'choose');
  assert.equal(mark.agent.area.name, 'Forum Mall');
});

/* ---------- C. Two cars ---------- */

test('C: two cars named: which one first, then the other is offered and booked on the same call', async () => {
  const r = await play('en', ['my brakes are squeaking', 'Swift and Creta']);
  assert.equal(r.agent.step, 'carPick');
  assert.equal(r.say, 'Which car is this booking for, the Maruti Swift or the Hyundai Creta? We can book the other one next.');
  const creta = await turn(r, 'the Creta');
  assert.equal(creta.agent.car.name, 'Hyundai Creta');
  assert.equal(creta.agent.otherCar, 'Maruti Swift');
  await turn(r, 'Koramangala');
  const first = await turn(r, 'yes');
  assert.equal(first.agent.step, 'secondCar');
  assert.match(first.say, /^Done\. Your booking number is (CF\d+)\..* Do you want to book the Maruti Swift too\?$/);
  const which = await turn(r, 'yes');
  assert.equal(which.say, 'Okay, the Maruti Swift. What is the problem with it?');
  const quoted = await turn(r, 'the same problem');
  assert.equal(quoted.agent.step, 'choose');
  assert.equal(quoted.agent.car.name, 'Maruti Swift');
  assert.deepEqual(quoted.agent.job.codes, ['BRK-SVC']);
  const second = await turn(r, 'yes');
  assert.ok(booked(second));
  assert.equal(second.agent.bookings.length, 2);
  assert.deepEqual(second.agent.bookings.map((b) => b.car), ['Hyundai Creta', 'Maruti Swift']);
  for (const b of second.agent.bookings) assert.equal(bookings.getBooking(b.id).status, 'booked');
  const bye = await turn(r, 'no');
  assert.equal(bye.agent.status, 'booked');
});

test('C: "the second one", a cue word, and a "no" to the other car (noted for the desk)', async () => {
  const r = await play('en', ['AC not cooling', 'I have a Swift and a Creta', 'the second one']);
  assert.equal(r.agent.car.name, 'Hyundai Creta');
  const cue = await play('en', ['AC not cooling', 'I have a Swift and a Creta, it is the Creta']);
  assert.equal(cue.agent.car.name, 'Hyundai Creta');
  assert.equal(cue.agent.step, 'area');
  const no = await play('en', ['AC not cooling', 'Swift and Creta', 'Swift', 'Koramangala', 'yes', 'no']);
  assert.equal(no.agent.step, 'anythingElse');
  assert.equal(no.agent.otherCar, null);
  assert.match(no.agent.notes.join(' '), /also has a Hyundai Creta; not booked/);
});

test('C: Claude naming two cars ("Maruti Swift and Hyundai Creta") asks which one', () =>
  withClaude(async () => {
    fakeClaude([{ ...blank, job_codes: ['BRK-SVC'], confidence: 'high' }, { ...blank, car: 'Maruti Swift and Hyundai Creta' }]);
    const start = call.startCall({ lang: 'en' });
    await call.handleTurn(start.callId, 'my brakes are squeaking');
    const r = await call.handleTurn(start.callId, 'the white one and the red one, a Swift and the Creta I think');
    assert.equal(r.agent.step, 'carPick');
  }));

/* ---------- D. Why this price ---------- */

test('D: "why is it so much?" gets parts and labour from the catalogue, scaled as the range, then the offer again', async () => {
  const q = await play('en', ['my brakes are squeaking', 'Creta', 'Koramangala']);
  const split = pricing.partsAndLabour('BRK-SVC', 'suv', 'bengaluru');
  const r = await turn(q, 'why is it so much?');
  assert.equal(r.agent.step, 'choose');
  assert.ok(
    r.say.startsWith(
      `Your Hyundai Creta is an SUV, and the price depends on the size of the car. Brake repair is about ${split.parts[0]} to ${split.parts[1]} rupees for parts and ${split.labour[0]} to ${split.labour[1]} rupees for labour. A mechanic can come `,
    ),
    r.say,
  );
  assert.match(r.say, /Shall I book it\?$/);
  // The split adds up to the quoted range, give or take the rounding.
  assert.ok(Math.abs(split.parts[0] + split.labour[0] - q.agent.offer.low) <= 100);
  assert.ok(Math.abs(split.parts[1] + split.labour[1] - q.agent.offer.high) <= 100);
  // "Will the price change?" keeps its own answer.
  const final = await turn(q, 'will the price change later?');
  assert.match(final.say, /^The price I gave is an estimate\./);
  // A check job: the visit finds the fault first. No car model: a typical car.
  const check = await play('en', ['my car keeps switching off at signals', 'not sure', 'not sure', 'Whitefield', 'how did you get this price?']);
  assert.match(check.say, /^This price is for a typical car\. For engine check, the mechanic first finds the fault at the visit/i);
  for (const [lang, line, word] of [['hi', 'इतना क्यों?', 'पार्ट्स'], ['kn', 'ಯಾಕೆ ಇಷ್ಟು?', 'ಪಾರ್ಟ್ಸ್'], ['ta', 'ஏன் இவ்வளவு?', 'பார்ட்ஸ'], ['te', 'ఎందుకు ఇంత?', 'పార్ట్స్']]) {
    const r2 = await play(lang, ['AC not cooling', 'Creta', 'Koramangala', line]);
    assert.ok(r2.say.includes(word), `${lang}: ${r2.say}`);
  }
});

test('D: "why so much" is answered from the rules even when Claude is on (Claude is not asked)', () =>
  withClaude(async () => {
    const requests = fakeClaude([{ ...blank, job_codes: ['BRK-SVC'], confidence: 'high' }, { ...blank, intent: 'question', faq: 'final' }]);
    const start = call.startCall({ lang: 'en' });
    await call.handleTurn(start.callId, 'my brakes are squeaking');
    await call.handleTurn(start.callId, 'Creta');
    await call.handleTurn(start.callId, 'Koramangala');
    const asked = requests.length;
    const r = await call.handleTurn(start.callId, 'why is it so much?');
    assert.equal(requests.length, asked, 'no Claude turn');
    assert.match(r.say, /for parts and .* for labour/);
  }));

/* ---------- E. Changing what was said ---------- */

test('E: remove one problem, keep only one, or remove the only one', async () => {
  const q = await play('en', ['my brakes are squeaking', 'Creta', 'Koramangala', 'also the AC is not cooling']);
  assert.deepEqual(q.agent.job.codes, ['BRK-SVC', 'AC-SVC']);
  const only = await turn(q, 'remove the brakes, only AC');
  assert.deepEqual(only.agent.job.codes, ['AC-SVC']);
  assert.equal(only.agent.step, 'choose');
  assert.match(only.say, /^Okay, I have removed brake repair\. AC service usually costs/);
  assert.ok(only.agent.offer.high < q.agent.offer.high, 're-quoted for what is left');
  const swap = await turn(q, 'no AC, just brakes');
  assert.deepEqual(swap.agent.job.codes, ['BRK-SVC']);
  assert.equal(swap.agent.booking, null, '"no" here is not a refusal of the offer');
  const gone = await turn(q, 'remove the brakes');
  assert.equal(gone.agent.step, 'problem');
  assert.equal(gone.say, 'Okay. Tell me again, what is the problem with the car?');
  const back = await turn(q, 'the clutch is slipping');
  assert.equal(back.agent.step, 'choose', 'the car and the place were kept');
  assert.deepEqual(back.agent.job.codes, ['CLUTCH']);
});

test('E: removing a problem in five languages; "not the brakes, it is the clutch" still replaces', async () => {
  for (const [lang, add, remove] of [
    ['hi', 'ब्रेक भी खराब है', 'ब्रेक हटा दो, सिर्फ एसी'],
    ['hi', 'brake bhi kharab hai', 'brake hata do, sirf AC'],
    ['kn', 'ಬ್ರೇಕ್ ಕೂಡ ಶಬ್ದ ಮಾಡ್ತಿದೆ', 'ಬ್ರೇಕ್ ಬೇಡ, ಎಸಿ ಮಾತ್ರ'],
    ['ta', 'பிரேக்கும் சத்தம் வருது', 'பிரேக் வேண்டாம், ஏசி மட்டும்'],
    ['te', 'బ్రేక్ కూడా శబ్దం చేస్తోంది', 'బ్రేక్ వద్దు, ఏసీ మాత్రమే'],
  ]) {
    const r = await play(lang, ['AC not cooling', 'Swift', 'Koramangala', add]);
    assert.deepEqual(r.agent.job.codes, ['AC-SVC', 'BRK-SVC'], `${lang}: ${add}`);
    const after = await turn(r, remove);
    assert.deepEqual(after.agent.job.codes, ['AC-SVC'], `${lang}: ${remove}`);
    assert.equal(after.agent.step, 'choose');
    assert.equal(after.lang, lang);
  }
  const fix = await play('en', ['my brakes are squeaking', 'Creta', 'Koramangala', 'actually it is not the brakes, it is the clutch']);
  assert.deepEqual(fix.agent.job.codes, ['CLUTCH']);
});

test('E: change the car, change the place, go back; questions at the price keep the offer', async () => {
  const q = await play('en', ['AC not cooling', 'Creta', 'Koramangala']);
  const car = await turn(q, "not Creta, it's a Swift");
  assert.equal(car.agent.car.name, 'Maruti Swift');
  assert.match(car.say, /^Okay, updated\. AC service usually costs/);
  const place = await turn(q, 'actually the car is in Whitefield');
  assert.equal(place.agent.area.name, 'Whitefield');
  assert.equal(place.agent.step, 'choose');
  const fee = await turn(q, 'how do I pay?');
  assert.match(fee.say, /^You pay the garage.*Shall I book it\?$/);
  const back = await turn(q, 'go back');
  assert.equal(back.agent.step, 'area');
  // Before the price too: a car change at the area question.
  const early = await play('en', ['AC not cooling', 'Creta', 'sorry not Creta, Swift']);
  assert.equal(early.agent.car.name, 'Maruti Swift');
  assert.equal(early.agent.step, 'area');
});

test("E: Claude's remove_problem lists the jobs to keep; a change naming only known jobs keeps those", () =>
  withClaude(async () => {
    fakeClaude([{ ...blank, job_codes: ['BRK-SVC', 'AC-SVC'], problems: ['BRK-SVC', 'AC-SVC'], confidence: 'high' }]);
    const start = call.startCall({ lang: 'en' });
    await call.handleTurn(start.callId, 'brakes squeak and the AC is warm');
    await call.handleTurn(start.callId, 'Creta');
    const q = await call.handleTurn(start.callId, 'Koramangala');
    assert.deepEqual(q.agent.job.codes, ['BRK-SVC', 'AC-SVC']);
    const requests = fakeClaude([{ ...blank, intent: 'remove_problem', job_codes: ['AC-SVC'] }]);
    const r = await call.handleTurn(start.callId, 'drop that first thing please');
    assert.equal(requests.length, 1);
    assert.match(requests[0].messages[0].content, /Already known: jobs=BRK-SVC, AC-SVC/);
    assert.deepEqual(r.agent.job.codes, ['AC-SVC']);
    assert.equal(r.agent.step, 'choose');
    // The probe-4 bug: Claude's change_problem naming a job we already have must not throw everything away.
    await call.handleTurn(start.callId, 'and the brakes too');
    fakeClaude([{ ...blank, intent: 'change_problem', job_codes: ['BRK-SVC'] }]);
    const kept = await call.handleTurn(start.callId, 'hmm let us keep it to the braking thing');
    assert.deepEqual(kept.agent.job.codes, ['BRK-SVC']);
    assert.equal(kept.agent.step, 'choose');
  }));

/* ---------- F. Anything else? ---------- */

test('F: after a booking, "anything else?"; a question is answered; no ends it with the booking number said once', async () => {
  const r = await play('en', ['AC not cooling', 'Swift', 'Koramangala', 'yes']);
  assert.equal(r.agent.status, 'in_progress');
  assert.equal(r.agent.step, 'anythingElse');
  assert.match(r.say, /^Done\. Your booking number is CF\d+\. .*Is there anything else I can help you with\?$/);
  assert.doesNotMatch(r.say, /Thank you for calling/);
  const fee = await turn(r, 'is the inspection for free?');
  assert.match(fee.say, /^There is no visit fee.*Is there anything else I can help you with\?$/);
  const yes = await turn(r, 'yes');
  assert.equal(yes.say, 'Sure. What else can I help you with?');
  const bye = await turn(r, 'no, that is all');
  assert.equal(bye.agent.status, 'booked');
  assert.equal(bye.ended, true);
  assert.equal(bye.say, 'Thank you for calling CarFix. Goodbye.');
});

test('F: silence at "anything else?" reprompts once, then ends politely (never a person)', async () => {
  const r = await play('en', ['AC not cooling', 'Swift', 'Koramangala', 'yes', '']);
  assert.equal(r.say, 'Is there anything else? You can say no to finish.');
  const end = await turn(r, '');
  assert.equal(end.agent.status, 'booked');
  assert.equal(end.agent.handoffReason, null);
  // After "no" twice to the offer too.
  const none = await play('en', ['AC not cooling', 'Swift', 'Koramangala', 'no', 'no', '', '']);
  assert.equal(none.agent.status, 'quoted');
  assert.equal(none.say, 'You can call us any time. Thank you for calling CarFix.');
});

test('F: a new problem: its own price when nothing was booked; noted for the team when the car is booked', async () => {
  const fresh = await play('en', ['AC not cooling', 'Swift', 'Koramangala', 'no', 'no', 'actually my brakes are squeaking too']);
  assert.equal(fresh.agent.step, 'choose');
  assert.deepEqual(fresh.agent.job.codes, ['BRK-SVC']);
  const done = await play('en', ['AC not cooling', 'Swift', 'Koramangala', 'yes', 'the brakes are also squeaking']);
  assert.equal(done.agent.step, 'anythingElse');
  assert.equal(done.say, 'I have noted brake repair as well. Our team will call you back about adding it to your booking. Is there anything else I can help you with?');
  assert.match(done.agent.notes[0], /^After booking CF\d+, the caller also asked about brake repair/);
  // Another car after the booking gets its own booking.
  const other = await play('en', ['AC not cooling', 'Swift', 'Koramangala', 'yes', 'my Creta has a dead battery']);
  assert.equal(other.agent.step, 'choose');
  assert.equal(other.agent.car.name, 'Hyundai Creta');
  // A change to the booking: noted, never changed by the assistant.
  const change = await play('en', ['AC not cooling', 'Swift', 'Koramangala', 'yes', 'actually change the place to Whitefield']);
  assert.match(change.say, /^I have noted that\. Our team will call you back to update your booking\./);
  // Safety still comes first.
  const fire = await play('en', ['AC not cooling', 'Swift', 'Koramangala', 'yes', 'wait, there is smoke from the bonnet']);
  assert.equal(fire.agent.handoffReason, 'emergency');
});

test('F: every new line exists in all five languages, in the right script', () => {
  const SCRIPT = { hi: /[ऀ-ॿ]/, kn: /[ಀ-೿]/, ta: /[஀-௿]/, te: /[ఀ-౿]/ };
  const keys = ['anythingElse', 'anythingElseAgain', 'anythingElseWhat', 'bye', 'byeNoBooking', 'nothingBooked', 'notServedOnly', 'notServedAgain', 'askSecondCar', 'askProblemFor', 'notedJob', 'notedChange', 'askCarSize', 'typicalCar', 'sizeNoted', 'askLandmark', 'spotLater', 'askWhichCar', 'carPickFirst', 'whySize', 'whySizeOnly', 'whyTypical', 'whyLine', 'whyCheck', 'removedJob', 'thinkingAck', 'askAreaIn', 'askAreaBothIn', 'askAreaAgainIn', 'sizeHatchback', 'sizeSedan', 'sizeSuv'];
  for (const key of keys) {
    assert.ok(PHRASES.en[key], key);
    for (const [lang, re] of Object.entries(SCRIPT)) assert.match(PHRASES[lang][key], re, `${lang}.${key}`);
  }
});

/* ---------- G. "Okay, one moment." while Claude thinks ---------- */

test('G: willAskClaude makes the same decision handleTurn makes, with no side effects', () =>
  withClaude(async () => {
    const requests = fakeClaude([{ ...blank, job_codes: ['AC-SVC'], confidence: 'high' }]);
    const start = call.startCall({ lang: 'en' });
    const lines = [
      'my AC is not cooling', // the problem: Claude
      'my car is on fire', // a safety handoff the rules hear: never Claude, never the acknowledgement
    ];
    const c1 = call.getCall(start.callId);
    const turns = c1.turns;
    assert.equal(call.willAskClaude(start.callId, lines[0]), true);
    assert.equal(c1.turns, turns, 'no side effects');
    assert.equal(call.willAskClaude(start.callId, lines[1]), false);
    assert.equal(call.willAskClaude(start.callId, ''), false);
    assert.equal(call.willAskClaude('no-such-call', 'hello'), false);

    // A whole call: before each turn, the prediction; after it, whether Claude was asked.
    const script = ['my AC is not cooling', 'Swift', 'the one my dad drives, a Honda thing', 'Koramangala', 'why is it so much?', 'hmm let me think', 'yes', 'no'];
    const c = call.startCall({ lang: 'en' });
    for (const line of script) {
      const before = requests.length;
      const predicted = call.willAskClaude(c.callId, line);
      await call.handleTurn(c.callId, line);
      assert.equal(requests.length - before, predicted ? 1 : 0, `"${line}": predicted ${predicted}`);
    }
    // Claude switched off for the call: never.
    config.claudeEnabled = false;
    const off = call.startCall({ lang: 'en' });
    assert.equal(call.willAskClaude(off.callId, 'my AC is not cooling'), false);
  }));

/** The socket conductor around call.js, with a stand-in bookings side; returns what it sent. */
function conductor() {
  const sent = [];
  const fakeBookings = { saveCall() {}, getCustomer: () => null, publicCustomer: () => null };
  const c = createCallConductor({ session: { lang: 'en' }, emit: (m) => sent.push(m), call, bookings: fakeBookings, rules });
  return { c, sent, says: () => sent.filter((m) => m.type === 'say') };
}

test('G: on the voice socket, a Claude turn first says "Okay, one moment.", and the reply continues that generation', () =>
  withClaude(async () => {
    fakeClaude([{ ...blank, job_codes: ['AC-SVC'], confidence: 'high' }]);
    const { c, says } = conductor();
    await c.start();
    const greet = says()[0];
    await c.onFinal({ text: 'my AC is not cooling', source: 'stt' });
    const [ackSay, reply] = says().slice(1);
    assert.equal(ackSay.promptId, 'v1.thinking_ack');
    assert.equal(ackSay.cache, true);
    assert.deepEqual(ackSay.clauses, [{ clauseId: 0, text: 'Okay, one moment.' }]);
    assert.ok(ackSay.genId > greet.genId);
    assert.equal(reply.genId, ackSay.genId, 'the reply plays after the acknowledgement, not over it');
    assert.equal(reply.clauses[0].clauseId, 1);
    assert.match(reply.clauses.map((x) => x.text).join(' '), /AC service/);

    // A turn the rules answer ("Swift"): no acknowledgement.
    const count = says().length;
    await c.onFinal({ text: 'Swift', source: 'stt' });
    assert.equal(says().length, count + 1);
    assert.notEqual(says().at(-1).promptId, 'v1.thinking_ack');

    // Never before a safety handoff the rules hear.
    const second = conductor();
    await second.c.start();
    await second.c.onFinal({ text: 'my car is on fire', source: 'stt' });
    assert.ok(second.says().every((m) => m.promptId !== 'v1.thinking_ack'));
    await c.end();
    await second.c.end();
  }));

test('G: talked over, the reply gets a new generation; CARFIX_THINKING_ACK off says nothing extra', () =>
  withClaude(async () => {
    // Claude answers only when let go, so the caller can talk over the acknowledgement first.
    let letGo;
    const gate = new Promise((resolve) => (letGo = resolve));
    brain.setClient({
      beta: {
        messages: {
          create: async () => {
            await gate;
            return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ ...blank, job_codes: ['AC-SVC'], confidence: 'high' }) }] };
          },
        },
      },
    });
    const { c, says } = conductor();
    await c.start();
    const pending = c.onFinal({ text: 'my AC is not cooling', source: 'stt' });
    await new Promise((resolve) => setImmediate(resolve));
    const ackSay = says().find((m) => m.promptId === 'v1.thinking_ack');
    assert.ok(ackSay, 'said before the reply');
    c.onPlayback({ genId: ackSay.genId, clauseId: 0, state: 'interrupted' });
    letGo();
    await pending;
    fakeClaude([{ ...blank, job_codes: ['AC-SVC'], confidence: 'high' }]);
    assert.ok(says().at(-1).genId > ackSay.genId);
    await c.end();

    const saved = config.thinkingAck;
    config.thinkingAck = false;
    try {
      const off = conductor();
      await off.c.start();
      await off.c.onFinal({ text: 'my AC is not cooling', source: 'stt' });
      assert.ok(off.says().every((m) => m.promptId !== 'v1.thinking_ack'));
      await off.c.end();
    } finally {
      config.thinkingAck = saved;
    }
  }));

test('G: CARFIX_THINKING_ACK is on unless set to 0/false/no/off', () => {
  const read = (value) =>
    execFileSync(process.execPath, ['-e', 'console.log(require("./server/config").thinkingAck)'], {
      cwd: require('node:path').join(__dirname, '..'),
      env: { ...process.env, CARFIX_THINKING_ACK: value },
    }).toString().trim();
  assert.equal(read(''), 'true');
  assert.equal(read('0'), 'false');
  assert.equal(read('off'), 'false');
  assert.equal(read('1'), 'true');
});
