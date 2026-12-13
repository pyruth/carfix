'use strict';

// Whole calls, played through the built-in rules (no AI key).
const test = require('node:test');
const assert = require('node:assert/strict');
const { call, bookings, play, customer, booked, withCities, ALL_CITIES } = require('./helpers');
const { PHRASES, MESSAGES, LANGUAGES } = require('../server/phrases');

test('English: a vague symptom becomes an inspection visit, booked in one call', async () => {
  const r = await play('en', ['My car keeps switching off at signals', 'Creta', 'Whitefield', 'yes']);
  assert.ok(booked(r), 'booked, then anything else?');
  assert.equal(r.agent.job.code, 'ENG-DIAG');
  assert.equal(r.agent.offer.kind, 'inspect');
  assert.equal(r.agent.offer.visitFee, 299);
  assert.equal(r.agent.car.segment, 'suv');
  assert.match(r.say, /CF\d{4}/);
  assert.match(r.say, new RegExp(`Mechanic ${r.agent.booking.mechanic} will come`));
  // The booking is real: the mechanic and the desk can see it.
  const b = bookings.getBooking(r.agent.booking.id);
  assert.equal(b.status, 'booked');
  assert.equal(b.estimate.visitFee, 299);
});

test('English: the car in the first sentence skips the car question', async () => {
  const r = await play('en', ["My Swift's brakes are making a noise"]);
  assert.equal(r.agent.step, 'area');
  assert.equal(r.agent.car.name, 'Maruti Swift');
  assert.equal(r.agent.job.code, 'BRK-SVC');
});

test('Hindi in Devanagari: full call', async () => {
  const r = await play('hi', ['मेरी गाड़ी का एसी ठंडा नहीं कर रहा', 'क्रेटा', 'इंदिरानगर में हूँ', 'हाँ जी']);
  assert.ok(booked(r), 'booked, then anything else?');
  assert.equal(r.agent.job.code, 'AC-SVC');
  assert.equal(r.agent.area.name, 'Indiranagar');
  assert.equal(r.lang, 'hi');
});

test('Hinglish in English letters: full call', async () => {
  const r = await play('hi', ['gaadi baar baar band ho rahi hai', 'baleno', 'HSR layout', 'haan']);
  assert.ok(booked(r), 'booked, then anything else?');
  assert.equal(r.agent.job.code, 'ENG-DIAG');
});

test('Kannada: brake noise is a repair with a price range, not an emergency', async () => {
  const quoted = await play('kn', ['ನನ್ನ ಕಾರಿನ ಬ್ರೇಕ್‌ನಲ್ಲಿ ಶಬ್ದ ಬರುತ್ತಿದೆ', 'ಕ್ರೆಟಾ', 'ಜಯನಗರ']);
  assert.equal(quoted.agent.step, 'choose');
  assert.equal(quoted.agent.offer.kind, 'fixed');
  assert.equal(quoted.agent.offer.visitFee, 0);
  assert.match(quoted.say, new RegExp(`${quoted.agent.offer.low} ರಿಂದ ${quoted.agent.offer.high}`));
  const yes = await call.handleTurn(quoted.callId, 'ಹೌದು');
  assert.ok(booked(yes), 'booked, then anything else?');
  assert.match(yes.say, /CF\d{4}/);
});

test('Tamil: full call', async () => {
  const r = await play('ta', ['என் கார் ஏசி கூலிங் ஆகல', 'இன்னோவா', 'கோரமங்கலா', 'ஆமா']);
  assert.ok(booked(r), 'booked, then anything else?');
  assert.equal(r.agent.job.code, 'AC-SVC');
  assert.equal(r.agent.car.name, 'Toyota Innova');
});

test('Telugu: a car that will not start becomes a starting check', async () => {
  const r = await play('te', ['నా కారు స్టార్ట్ అవ్వడం లేదు', 'స్విఫ్ట్', 'కోరమంగళ', 'అవును']);
  assert.ok(booked(r), 'booked, then anything else?');
  assert.equal(r.agent.job.code, 'START-DIAG');
  assert.equal(r.lang, 'te');
  assert.match(r.say, /బుకింగ్ నంబర్ CF\d{4}/);
});

test('The call follows the language the caller speaks', async () => {
  const r = await play('en', ['ನನ್ನ ಕಾರಿನ ಬ್ರೇಕ್‌ನಲ್ಲಿ ಶಬ್ದ ಬರುತ್ತಿದೆ']);
  assert.equal(r.lang, 'kn');
  assert.match(r.say, /ನಿಮ್ಮ ಕಾರು ಯಾವುದು/);
  // A one-word English answer ("Swift") does not switch it back to English.
  const next = await call.handleTurn(r.callId, 'Swift');
  assert.equal(next.lang, 'kn');
});

test('"Yes" in English letters books a Tamil call', async () => {
  const r = await play('ta', ['என் கார் பிரேக் போடும்போது சத்தம் வருது', 'இன்னோவா', 'கோரமங்கலா', 'Aama.']);
  assert.ok(booked(r), 'booked, then anything else?');
  assert.equal(r.lang, 'ta');
});

test('Workshop jobs offer pickup and drop', async () => {
  const r = await play('en', ['clutch is slipping', 'Verna', 'Hebbal']);
  assert.equal(r.agent.offer.where, 'workshop');
  assert.match(r.say, /pick up the car/);
  const booked = await call.handleTurn(r.callId, 'yes');
  assert.match(booked.say, /pick up your car/);
  assert.equal(bookings.getBooking(booked.agent.booking.id).where, 'workshop');
});

test('Safety: brakes that do not work go straight to a person, in every language', async () => {
  for (const [lang, line] of [
    ['en', 'my brakes are not working'],
    ['hi', 'ब्रेक काम नहीं कर रहा'],
    ['hi', 'brake nahi lag raha'],
    ['kn', 'ಬ್ರೇಕ್ ಕೆಲಸ ಮಾಡುತ್ತಿಲ್ಲ'],
    ['ta', 'பிரேக் பிடிக்கல'],
    ['te', 'బ్రేక్ పడటం లేదు'],
    ['te', 'యాక్సిడెంట్ అయింది'],
  ]) {
    const r = await play(lang, [line]);
    assert.equal(r.agent.handoffReason, 'emergency', `${lang}: ${line}`);
    assert.equal(r.ended, true);
  }
});

test('Safety: everyday words do not raise false alarms', async () => {
  for (const line of ['my gear is stuck', 'AC switch is stuck', 'need service urgently', 'गाड़ी आगे नहीं बढ़ रही, क्लच की दिक्कत']) {
    const r = await play('en', [line]);
    assert.notEqual(r.agent.status, 'handoff', line);
  }
  const address = await play('en', ['battery is dead', 'Alto', 'near the highway in Hebbal']);
  assert.equal(address.agent.step, 'choose');
});

test('Complaints and requests for a person hand over with what was said', async () => {
  const complaint = await play('en', ['your mechanic damaged my car last week']);
  assert.equal(complaint.agent.handoffReason, 'complaint');
  assert.match(complaint.agent.handoffNote, /damaged my car/);

  const human = await play('ta', ['ஏசி கூலிங் இல்லை', 'ஸ்விஃப்ட்', 'ஏஜென்ட் கிட்ட பேசணும்']);
  assert.equal(human.agent.handoffReason, 'caller_asked');
  assert.equal(human.agent.car.name, 'Maruti Swift');

  for (const line of ['I want to talk to a person', 'can I speak to someone', 'please transfer me']) {
    const asked = await play('en', ['AC is not cooling', 'Honda City', line]);
    assert.equal(asked.agent.handoffReason, 'caller_asked', line);
  }
});

test('Saying no twice ends the call without a booking', async () => {
  const once = await play('en', ['need a general service', 'Polo', 'BTM', 'no']);
  assert.equal(once.agent.status, 'in_progress');
  assert.match(once.say, /another day or time/);
  const twice = await call.handleTurn(once.callId, 'no');
  assert.equal(twice.agent.step, 'anythingElse');
  assert.equal(twice.say, 'Okay, nothing is booked. Is there anything else I can help you with?');
  const bye = await call.handleTurn(once.callId, 'no');
  assert.equal(bye.agent.status, 'quoted');
  assert.equal(bye.agent.booking, null);
  assert.equal(bye.say, 'You can call us any time. Thank you for calling CarFix.');
});

test('"No, tomorrow evening" moves the offer instead of ending', async () => {
  const r = await play('en', ['need a general service', 'Polo', 'BTM', 'no, tomorrow evening']);
  assert.equal(r.agent.status, 'in_progress');
  assert.equal(r.agent.offer.slot, 'tomorrow, 5 to 7 pm');
  assert.match(r.say, /Shall I book it\?$/);
});

test('"No problem, book it" books, and a question is never heard as yes', async () => {
  const yes = await play('en', ['need a car wash', 'Polo', 'BTM', 'no problem, book it']);
  assert.ok(booked(yes), 'booked, then anything else?');
  const question = await play('hi', ['सर्विस करानी है', 'ऑल्टो', 'जयनगर', 'मैकेनिक कहां से आएगा']);
  assert.equal(question.agent.status, 'in_progress');
  assert.equal(question.agent.booking, null);
});

test('Unknown car and area are kept as spoken; non-answers are asked again', async () => {
  // An area we do not know is taken as Bengaluru, the one city we book in.
  const kengeri = await play('en', ['need a general service', 'I have a Skoda Rapid', 'I am in Kengeri', 'yes']);
  assert.ok(booked(kengeri), 'booked, then anything else?');
  assert.equal(kengeri.agent.car.name, 'Skoda Rapid');
  assert.equal(kengeri.agent.area.name, 'Kengeri');
  assert.equal(kengeri.agent.area.city, 'Bengaluru');

  // With several cities served, the city is asked once, then the garages are from that city.
  await withCities(ALL_CITIES, async () => {
    const cityAsked = await play('en', ['need a general service', 'I have a Skoda Rapid', 'I am in Kengeri']);
    assert.equal(cityAsked.agent.step, 'city');
    assert.equal(cityAsked.say, 'Which city is that in?');
    await call.handleTurn(cityAsked.callId, 'Bangalore');
    const known = await call.handleTurn(cityAsked.callId, 'yes');
    assert.ok(booked(known), 'booked, then anything else?');
    assert.equal(known.agent.area.name, 'Kengeri, Bengaluru');
    assert.equal(known.agent.area.city, 'Bengaluru');
  });

  // A word that is no answer at all: the team or another try, in the caller's language, no examples.
  const odd = await play('en', ['need a general service', 'hmm wait']);
  assert.equal(odd.agent.step, 'car');
  assert.match(odd.say, /didn't get the car name\. Shall I connect you to our team/);
  // Not knowing the car: the size is asked once; not knowing again moves on with a typical car.
  const unsure = await play('en', ['need a general service', "I don't know"]);
  assert.equal(unsure.agent.step, 'carSize');
  const skipped = await call.handleTurn(unsure.callId, 'not sure');
  assert.equal(skipped.agent.step, 'area');
});

test('Not understanding twice hands over; hearing nothing three times says goodbye and ends', async () => {
  const twice = await play('en', ['umm hello', 'I am not sure what to say']);
  assert.equal(twice.agent.handoffReason, 'unsure');
  const silent = await play('en', ['', '', '']);
  assert.equal(silent.agent.status, 'abandoned');
  assert.equal(silent.agent.handoffReason, null);
});

test('"Repeat" replays the last question', async () => {
  const r = await play('en', ['need a car wash', 'Polo', 'BTM']);
  const again = await call.handleTurn(r.callId, 'repeat please');
  assert.equal(again.say, r.say);
});

test('A returning caller is asked once if the car is in the same place', async () => {
  const c = customer('bengaluru');
  const first = await play('en', ['My AC is not cooling', 'Swift', 'Koramangala', 'yes'], { customer: c.customer });
  assert.ok(booked(first), 'booked, then anything else?');
  const again = await play('ta', ['என் கார் பிரேக்கில் சத்தம் வருது', 'ஸ்விஃப்ட்'], { customer: bookings.publicCustomer(bookings.getCustomer(c.customer.id)) });
  assert.equal(again.agent.step, 'lastArea');
  assert.match(again.say, /கோரமங்கலா/);
  const yes = await call.handleTurn(again.callId, 'ஆமா');
  assert.equal(yes.agent.step, 'choose');
  assert.equal(yes.agent.area.name, 'Koramangala');
  // Naming another place answers it too.
  const moved = await play('en', ['My AC is not cooling', 'Swift', 'no, it is in Indiranagar'], { customer: bookings.publicCustomer(bookings.getCustomer(c.customer.id)) });
  assert.equal(moved.agent.step, 'choose');
  assert.equal(moved.agent.area.name, 'Indiranagar');
});

test('The spoken offer is short: the price, one time, one question, no garage names', async () => {
  const { catalogue } = require('../server/pricing');
  const garageNames = catalogue.garages.flatMap((g) => Object.values(g.name));
  for (const lang of ['en', 'hi', 'kn', 'ta', 'te']) {
    const r = await play(lang, ['my car keeps switching off at signals', 'Creta', 'Whitefield']);
    assert.equal(r.agent.step, 'choose', lang);
    const sentences = r.say.split(/(?<=[.?!।])\s+/);
    assert.ok(sentences.length <= 5, `${lang}: ${sentences.length} sentences`);
    assert.ok(r.say.length < 330, `${lang}: ${r.say.length} characters`);
    // 13 Dec: an inspection says the likely cost too, then the visit fee ("the same 299 for all").
    assert.match(r.say, new RegExp(String(r.agent.offer.high)), `${lang}: an inspection speaks the likely range`);
    assert.match(r.say, /299/);
    for (const name of garageNames) assert.ok(!r.say.includes(name), `${lang} names a garage: ${name}`);
  }
});

test('A person on the desk can take a handed-over call', async () => {
  const r = await play('en', ['my brakes are not working']);
  assert.equal(r.agent.status, 'handoff');
  assert.equal(call.takeCall('no-such-call').status, 404);
  const taken = call.takeCall(r.callId);
  assert.ok(taken.agent.agentJoinedAt);
  assert.ok(call.callStatus(r.callId).agent.agentJoinedAt, 'the caller sees it too');
  const booked = await play('en', ['need a car wash', 'Polo', 'BTM', 'yes']);
  assert.equal(call.takeCall(booked.callId).status, 409, 'only handed-over calls');
});

test('Every language has every phrase and every message', () => {
  for (const lang of LANGUAGES) {
    for (const key of Object.keys(PHRASES.en)) assert.ok(PHRASES[lang.id][key], `${lang.id} is missing phrase "${key}"`);
    for (const key of Object.keys(MESSAGES.en)) assert.ok(MESSAGES[lang.id][key], `${lang.id} is missing message "${key}"`);
  }
});

test("Across India (every city served): the mechanic comes from a garage in the caller's city", () => withCities(ALL_CITIES, async () => {
  const { catalogue } = require('../server/pricing');
  const cityOf = (garageId) => catalogue.garages.find((g) => g.id === garageId).city;
  for (const [lang, lines, area, city] of [
    ['en', ['My AC is not cooling', 'Creta', 'Andheri Mumbai', 'yes'], 'Andheri', 'mumbai'],
    ['ta', ['என் கார் ஏசி வேலை செய்யல', 'ஸ்விஃப்ட்', 'அண்ணா நகர் சென்னை', 'ஆமா'], 'Anna Nagar', 'chennai'],
    ['hi', ['मेरी गाड़ी का एसी ठंडा नहीं कर रहा', 'क्रेटा', 'करोल बाग दिल्ली', 'हाँ'], 'Karol Bagh', 'delhi'],
    ['te', ['నా కారు స్టార్ట్ అవ్వడం లేదు', 'స్విఫ్ట్', 'కూకట్‌పల్లి', 'అవును'], 'Kukatpally', 'hyderabad'],
    ['en', ['My AC is not cooling', 'Swift', 'Indiranagar', 'yes'], 'Indiranagar', 'bengaluru'],
  ]) {
    const r = await play(lang, lines);
    assert.ok(booked(r), lines.join(' / '));
    assert.equal(r.agent.area.name, area);
    const b = bookings.getBooking(r.agent.booking.id);
    assert.equal(cityOf(b.garageId), city, `${b.garageId} is not in ${city}`);
  }
  // A place in a city we do not serve yet: told kindly, and saved for later.
  const before = bookings.notServiceableList().length;
  const lucknow = await play('en', ['My AC is not cooling', 'Swift', 'Indira Nagar Lucknow']);
  assert.equal(lucknow.agent.step, 'anythingElse');
  assert.match(lucknow.say, /^Sorry, CarFix is only in Bengaluru, Chennai, /);
  assert.equal(bookings.notServiceableList().length, before + 1);
  const bye = await call.handleTurn(lucknow.callId, 'no');
  assert.equal(bye.agent.status, 'not_served');
  // A city we cover, said on its own, is enough.
  const pune = await play('en', ['My AC is not cooling', 'Swift', 'Pune']);
  assert.equal(pune.agent.step, 'choose');
  assert.ok(pune.agent.offer.low > 0);
}));

test('A short answer heard as another language does not switch the call', async () => {
  const quoted = await play('ta', ['என் கார் ஏசி வேலை செய்யல', 'ஸ்விஃப்ட்', 'கோரமங்கலா']);
  assert.equal(quoted.agent.step, 'choose');
  // Speech recognition guesses Telugu or Kannada for a one-word Tamil "yes".
  for (const [word, guess] of [['ஆமா', 'te'], ['అవును', 'te'], ['ಹೌದು', 'kn'], ['ok', 'en'], ['haan', 'hi']]) {
    const c = call.startCall({ lang: 'ta' });
    await call.handleTurn(c.callId, 'என் கார் ஏசி வேலை செய்யல');
    const r = await call.handleTurn(c.callId, word, guess);
    assert.equal(r.lang, 'ta', `${word} heard as ${guess}`);
  }
  const yes = await call.handleTurn(quoted.callId, 'ஆமா', 'te');
  assert.ok(booked(yes), 'booked, then anything else?');
  assert.equal(yes.lang, 'ta');
});

test('A real sentence in another language still switches the call', async () => {
  const c = call.startCall({ lang: 'ta' });
  const r = await call.handleTurn(c.callId, 'मेरी गाड़ी का एसी ठंडा नहीं कर रहा', 'hi');
  assert.equal(r.lang, 'hi');
  const e = call.startCall({ lang: 'ta' });
  const r2 = await call.handleTurn(e.callId, 'my car AC is not cooling at all', 'en');
  assert.equal(r2.lang, 'en');
});

test('Asking which garage gets the standard answer, with no garage names', async () => {
  const q = await play('en', ['My AC is not cooling', 'Swift', 'Koramangala']);
  const r = await call.handleTurn(q.callId, 'which garage is it?');
  assert.match(r.say, /^We send a trusted mechanic from a partner garage near you/);
  assert.equal(r.agent.step, 'choose');
});
