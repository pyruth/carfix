'use strict';

// Whole calls, played through the built-in rules (no AI key).
const test = require('node:test');
const assert = require('node:assert/strict');
const { call, play } = require('./helpers');
const { PHRASES, MESSAGES, LANGUAGES } = require('../server/phrases');

test('English: a vague symptom becomes an inspection visit, booked in one call', async () => {
  const r = await play('en', ['My car keeps switching off at signals', 'Creta', 'Whitefield', 'yes']);
  assert.equal(r.agent.status, 'booked');
  assert.equal(r.agent.job.code, 'ENG-DIAG');
  assert.equal(r.agent.quote.kind, 'inspect');
  assert.equal(r.agent.quote.fee, 299);
  assert.equal(r.agent.car.segment, 'suv');
  assert.match(r.say, /CF\d{4}/);
  assert.deepEqual(r.inbox.map((m) => m.type), ['quotes', 'booking']);
});

test('English: the car in the first sentence skips the car question', async () => {
  const r = await play('en', ["My Swift's brakes are making a noise"]);
  assert.equal(r.agent.step, 'area');
  assert.equal(r.agent.car.name, 'Maruti Swift');
  assert.equal(r.agent.job.code, 'BRK-SVC');
});

test('Hindi in Devanagari: full call', async () => {
  const r = await play('hi', ['मेरी गाड़ी का एसी ठंडा नहीं कर रहा', 'क्रेटा', 'इंदिरानगर में हूँ', 'हाँ जी']);
  assert.equal(r.agent.status, 'booked');
  assert.equal(r.agent.job.code, 'AC-SVC');
  assert.equal(r.agent.area.name, 'Indiranagar');
  assert.equal(r.lang, 'hi');
});

test('Hinglish in English letters: full call', async () => {
  const r = await play('hi', ['gaadi baar baar band ho rahi hai', 'baleno', 'HSR layout', 'haan']);
  assert.equal(r.agent.status, 'booked');
  assert.equal(r.agent.job.code, 'ENG-DIAG');
});

test('Kannada: brake noise is a repair, not an emergency, and "cheapest" switches garage', async () => {
  const quoted = await play('kn', ['ನನ್ನ ಕಾರಿನ ಬ್ರೇಕ್‌ನಲ್ಲಿ ಶಬ್ದ ಬರುತ್ತಿದೆ', 'ಕ್ರೆಟಾ', 'ಜಯನಗರ']);
  assert.equal(quoted.agent.step, 'choose');
  const cheapest = quoted.agent.quote.options.find((o) => o.tags.includes('cheapest'));
  const asked = await call.handleTurn(quoted.callId, 'ಕಡಿಮೆ ಬೆಲೆ');
  assert.equal(asked.agent.quote.selectedN, cheapest.n);
  const booked = await call.handleTurn(quoted.callId, 'ಹೌದು');
  assert.equal(booked.agent.booking.garage, cheapest.garage);
  assert.match(booked.say, /CF\d{4}/);
});

test('Tamil: full call', async () => {
  const r = await play('ta', ['என் கார் ஏசி கூலிங் ஆகல', 'இன்னோவா', 'கோரமங்கலா', 'ஆமா']);
  assert.equal(r.agent.status, 'booked');
  assert.equal(r.agent.job.code, 'AC-SVC');
  assert.equal(r.agent.car.name, 'Toyota Innova');
});

test('Telugu: a car that will not start becomes a starting check', async () => {
  const r = await play('te', ['నా కారు స్టార్ట్ అవ్వడం లేదు', 'స్విఫ్ట్', 'కోరమంగళ', 'అవును']);
  assert.equal(r.agent.status, 'booked');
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

test('After switching garage, "yes" (even in English letters) books the garage just offered', async () => {
  const r = await play('ta', ['என் கார் பிரேக் போடும்போது சத்தம் வருது', 'இன்னோவா', 'கோரமங்கலா']);
  const cheapest = r.agent.quote.options.find((o) => o.tags.includes('cheapest'));
  await call.handleTurn(r.callId, 'குறைந்த விலை');
  const booked = await call.handleTurn(r.callId, 'Aama.');
  assert.equal(booked.agent.status, 'booked');
  assert.equal(booked.agent.booking.garage, cheapest.garage);
});

test('Workshop jobs offer pickup and drop', async () => {
  const r = await play('en', ['clutch is slipping', 'Verna', 'Hebbal']);
  assert.equal(r.agent.quote.where, 'workshop');
  assert.match(r.say, /pick up the car/);
  const booked = await call.handleTurn(r.callId, 'yes');
  assert.match(booked.say, /pick up your car/);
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
});

test('Saying no twice ends the call without a booking; the quotes stay on the phone', async () => {
  const once = await play('en', ['need a general service', 'Polo', 'BTM', 'no']);
  assert.equal(once.agent.status, 'in_progress');
  const twice = await call.handleTurn(once.callId, 'no');
  assert.equal(twice.agent.status, 'quoted');
  assert.equal(twice.agent.booking, null);
  assert.deepEqual(twice.inbox.map((m) => m.type), ['quotes']);
});

test('"No, the earliest one" switches garage instead of ending', async () => {
  const r = await play('en', ['need a general service', 'Polo', 'BTM', 'no, the earliest one']);
  assert.equal(r.agent.status, 'in_progress');
  const earliest = r.agent.quote.options.find((o) => o.tags.includes('earliest'));
  assert.equal(r.agent.quote.selectedN, earliest.n);
});

test('"No problem, book it" books, and a question is never heard as yes', async () => {
  const yes = await play('en', ['need a car wash', 'Polo', 'BTM', 'no problem, book it']);
  assert.equal(yes.agent.status, 'booked');
  const question = await play('hi', ['सर्विस करानी है', 'ऑल्टो', 'जयनगर', 'मैकेनिक कहां से आएगा']);
  assert.equal(question.agent.status, 'in_progress');
  assert.equal(question.agent.booking, null);
});

test('Picking by position on the quotes card', async () => {
  const r = await play('en', ['need a general service', 'Polo', 'BTM', 'the second one']);
  assert.equal(r.agent.quote.selectedN, 2);
});

test('Unknown car and area are kept as spoken; non-answers are asked again', async () => {
  // An area we do not know: the city is asked once, then the garages are from that city.
  const cityAsked = await play('en', ['need a general service', 'I have a Skoda Rapid', 'I am in Kengeri']);
  assert.equal(cityAsked.agent.step, 'city');
  assert.equal(cityAsked.say, 'Which city is that in?');
  await call.handleTurn(cityAsked.callId, 'Bangalore');
  const known = await call.handleTurn(cityAsked.callId, 'yes');
  assert.equal(known.agent.status, 'booked');
  assert.equal(known.agent.car.name, 'Skoda Rapid');
  assert.equal(known.agent.area.name, 'Kengeri, Bengaluru');
  assert.equal(known.agent.area.city, 'Bengaluru');

  const unsure = await play('en', ['need a general service', "I don't know"]);
  assert.equal(unsure.agent.step, 'car');
  assert.match(unsure.say, /Which car is it\? For example/);
  const skipped = await call.handleTurn(unsure.callId, 'not sure');
  assert.equal(skipped.agent.step, 'area');
});

test('Not understanding twice, or hearing nothing three times, hands over', async () => {
  const twice = await play('en', ['umm hello', 'I am not sure what to say']);
  assert.equal(twice.agent.handoffReason, 'unsure');
  const silent = await play('en', ['', '', '']);
  assert.equal(silent.agent.handoffReason, 'unsure');
});

test('"Repeat" replays the last question', async () => {
  const r = await play('en', ['need a car wash', 'Polo', 'BTM']);
  const again = await call.handleTurn(r.callId, 'repeat please');
  assert.equal(again.say, r.say);
});

test('After booking: the mechanic sends the final price and the caller approves it', async () => {
  const r = await play('en', ['need a general service', 'Swift', 'Koramangala', 'yes'], 'desk-a');
  const items = call.draftFinalQuote(r.callId, 'desk-a');
  assert.ok(items.length >= 2);

  assert.equal(call.sendFinalQuote(r.callId, 'someone-else', items).status, 404, 'another desk cannot send');
  assert.equal(call.sendFinalQuote(r.callId, 'desk-a', []).status, 400);

  const sent = call.sendFinalQuote(r.callId, 'desk-a', [{ label: 'Oil and filters', amount: 2100 }, { label: 'Labour', amount: 900 }]);
  assert.equal(sent.agent.finalQuote.total, 3000);
  assert.equal(sent.inbox.at(-1).type, 'final_quote');

  const approved = call.decide(r.callId, 'approve');
  assert.equal(approved.agent.finalQuote.status, 'approved');
  assert.equal(approved.inbox.at(-1).type, 'info');
  assert.equal(call.sendFinalQuote(r.callId, 'desk-a', items).status, 409, 'no changes after approval');
});

test('Each desk sees only its own calls', async () => {
  await play('en', ['need a car wash', 'Polo', 'BTM', 'yes'], 'desk-x');
  await play('en', ['my brakes failed'], 'desk-x');
  const mine = call.deskList('desk-x');
  assert.equal(mine.stats.calls, 2);
  assert.equal(mine.stats.booked, 1);
  assert.equal(mine.stats.handoff, 1);
  assert.equal(call.deskList('desk-y').stats.calls, 0);
  assert.equal(call.deskList('').stats.calls, 0);
});

test('The spoken estimate is short: no ranges, no causes, one garage, one question', async () => {
  for (const lang of ['en', 'hi', 'kn', 'ta', 'te']) {
    const r = await play(lang, ['my car keeps switching off at signals', 'Creta', 'Whitefield']);
    assert.equal(r.agent.step, 'choose', lang);
    const sentences = r.say.split(/(?<=[.?!।])\s+/);
    assert.ok(sentences.length <= 5, `${lang}: ${sentences.length} sentences`);
    assert.ok(r.say.length < 260, `${lang}: ${r.say.length} characters`);
    assert.doesNotMatch(r.say, new RegExp(String(r.agent.quote.high)), `${lang} speaks the top of the range`);
    assert.match(r.say, /299/);
  }
});

test('A person on the desk can take a handed-over call', async () => {
  const r = await play('en', ['my brakes are not working'], 'desk-t');
  assert.equal(call.takeCall(r.callId, 'other-desk').status, 404);
  const taken = call.takeCall(r.callId, 'desk-t');
  assert.ok(taken.agent.agentJoinedAt);
  const booked = await play('en', ['need a car wash', 'Polo', 'BTM', 'yes'], 'desk-t');
  assert.equal(call.takeCall(booked.callId, 'desk-t').status, 409, 'only handed-over calls');
});

test('Every language has every phrase and every message', () => {
  for (const lang of LANGUAGES) {
    for (const key of Object.keys(PHRASES.en)) assert.ok(PHRASES[lang.id][key], `${lang.id} is missing phrase "${key}"`);
    for (const key of Object.keys(MESSAGES.en)) assert.ok(MESSAGES[lang.id][key], `${lang.id} is missing message "${key}"`);
  }
});

test('Across India: quotes come from garages in the caller\'s city', async () => {
  const garagesIn = (city) => require('../server/pricing').catalogue.garages.filter((g) => g.city === city).map((g) => g.name.en);
  for (const [lang, lines, area, city] of [
    ['en', ['My AC is not cooling', 'Creta', 'Andheri Mumbai', 'yes'], 'Andheri', 'mumbai'],
    ['ta', ['என் கார் ஏசி வேலை செய்யல', 'ஸ்விஃப்ட்', 'அண்ணா நகர் சென்னை', 'ஆமா'], 'Anna Nagar', 'chennai'],
    ['hi', ['मेरी गाड़ी का एसी ठंडा नहीं कर रहा', 'क्रेटा', 'करोल बाग दिल्ली', 'हाँ'], 'Karol Bagh', 'delhi'],
    ['te', ['నా కారు స్టార్ట్ అవ్వడం లేదు', 'స్విఫ్ట్', 'కూకట్‌పల్లి', 'అవును'], 'Kukatpally', 'hyderabad'],
    ['en', ['My AC is not cooling', 'Swift', 'Indiranagar', 'yes'], 'Indiranagar', 'bengaluru'],
  ]) {
    const r = await play(lang, lines);
    assert.equal(r.agent.status, 'booked', lines.join(' / '));
    assert.equal(r.agent.area.name, area);
    assert.ok(garagesIn(city).includes(r.agent.booking.garage), `${r.agent.booking.garage} is not in ${city}`);
  }
  // A place named in another city is not taken for Bangalore's Indiranagar.
  const lucknow = await play('en', ['My AC is not cooling', 'Swift', 'Indira Nagar Lucknow']);
  assert.equal(lucknow.agent.status, 'handoff');
  assert.equal(lucknow.agent.handoffReason, 'no_coverage');
  assert.match(lucknow.say, /do not have partner garages there yet. I am transferring your call/);
  // A city we cover, said on its own, is enough.
  const pune = await play('en', ['My AC is not cooling', 'Swift', 'Pune']);
  assert.equal(pune.agent.step, 'choose');
  assert.ok(garagesIn('pune').includes(pune.agent.quote.options[0].garage));
});

test('A short answer heard as another language does not switch the call', async () => {
  const quoted = await play('ta', ['என் கார் ஏசி வேலை செய்யல', 'ஸ்விஃப்ட்', 'அண்ணா நகர் சென்னை']);
  assert.equal(quoted.agent.step, 'choose');
  // Speech recognition guesses Telugu or Kannada for a one-word Tamil "yes".
  for (const [word, guess] of [['ஆமா', 'te'], ['అవును', 'te'], ['ಹೌದು', 'kn'], ['ok', 'en'], ['haan', 'hi']]) {
    const c = call.startCall({ lang: 'ta' });
    await call.handleTurn(c.callId, 'என் கார் ஏசி வேலை செய்யல');
    const r = await call.handleTurn(c.callId, word, guess);
    assert.equal(r.lang, 'ta', `${word} heard as ${guess}`);
  }
  const booked = await call.handleTurn(quoted.callId, 'ஆமா', 'te');
  assert.equal(booked.agent.status, 'booked');
  assert.equal(booked.lang, 'ta');
});

test('A real sentence in another language still switches the call', async () => {
  const c = call.startCall({ lang: 'ta' });
  const r = await call.handleTurn(c.callId, 'मेरी गाड़ी का एसी ठंडा नहीं कर रहा', 'hi');
  assert.equal(r.lang, 'hi');
  const e = call.startCall({ lang: 'ta' });
  const r2 = await call.handleTurn(e.callId, 'my car AC is not cooling at all', 'en');
  assert.equal(r2.lang, 'en');
});

test('Naming a garage books that garage, not the suggested one', async () => {
  const { catalogue } = require('../server/pricing');
  // As in a real call: "don't want that? <garage>-car, book <garage>-car", in Tamil.
  const quoted = await play('ta', ['என் கார் ஏசி வேலை செய்யல', 'ஸ்விஃப்ட்', 'கோரமங்கலா']);
  const pick = quoted.agent.quote.options.find((o) => !o.suggested);
  const g = catalogue.garages.find((x) => x.name.en === pick.garage);
  const word = g.name.ta.split(' ')[0];
  const r = await call.handleTurn(quoted.callId, `காம்பேடி வேணா? ${word}க்கார், ${word}க்கார் புக் பண்ணுங்க.`);
  assert.equal(r.agent.status, 'booked');
  assert.equal(r.agent.booking.garage, pick.garage);

  // In English letters, another spelling, after turning down the suggested one.
  const en = await play('en', ['My AC is not cooling', 'Swift', 'Koramangala']);
  const other = en.agent.quote.options.find((o) => !o.suggested);
  const suggested = en.agent.quote.options.find((o) => o.suggested);
  const spelt = other.garage.split(' ')[0].replace(/i$/, 'hi');
  // A "not" in the sentence means it checks before booking.
  const asked = await call.handleTurn(en.callId, `not ${suggested.garage.split(' ')[0]}, book ${spelt} please`);
  assert.match(asked.say, new RegExp(`^${other.garage}.*Shall I book it\\?$`));
  const r2 = await call.handleTurn(en.callId, 'yes');
  assert.equal(r2.agent.status, 'booked');
  assert.equal(r2.agent.booking.garage, other.garage);
});

test('Garages in other cities can be picked by their name too', async () => {
  const q = await play('en', ['My AC is not cooling', 'Swift', 'Andheri Mumbai']);
  const other = q.agent.quote.options.find((o) => !o.suggested);
  const place = other.garage.replace(/ (Auto Works|Car Care|Motors|Wheels|Garage|Auto Hub)$/, '');
  const r = await call.handleTurn(q.callId, `yes, book ${place}`);
  assert.equal(r.agent.status, 'booked');
  assert.equal(r.agent.booking.garage, other.garage);
});
