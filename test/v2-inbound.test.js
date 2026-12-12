'use strict';

// V2 conductor, inbound quotation calls, rules only (no model): drills 1, 2, 3, 6, 7, 8.
process.env.ANTHROPIC_API_KEY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const pricing = require('../server/pricing');
const { rupees } = require('../server/voice/prompts');
const { createTextCall } = require('../server/voice/text-call');
const { createAppMock } = require('../server/voice/app-mock');

// Noon in Bengaluru on 12 Dec 2026.
const NOW = Date.parse('2026-12-12T06:30:00Z');
const clock = { now: () => NOW, setTimeout, clearTimeout };
const PRIYA = '+919800000001';

function newCall(opts = {}) {
  const mock = opts.mock || createAppMock({ clock, seed: 'demo' });
  return createTextCall({ phone: PRIYA, clock, mock, ...opts });
}

const priceFor = (carId, year, jobCodes) =>
  pricing.quote({ carId, year, jobCodes, visitFeePaise: 20000, now: new Date(NOW), city: 'bengaluru' });

/** Every number said in a quotation, except the model year. */
const numbersIn = (text, year) => (text.match(/\d+(?:,\d+)*/g) || []).filter((n) => n !== String(year));

test('drill 1: brakes squeaking → year → readback → a quotation from the table → consent → link in the inbox', async () => {
  const log = [];
  const mock = createAppMock({ clock, seed: 'demo' });
  const confirm = mock.confirm;
  mock.confirm = (arg) => {
    const r = confirm(arg);
    log.push({ kind: 'confirm', ok: r.ok });
    return r;
  };
  const call = newCall({ mock, onAction: (a) => a.type === 'say' && log.push({ kind: 'say', promptId: a.promptId }) });

  await call.start();
  assert.equal(call.lastSay().promptId, 'greeting');
  assert.equal(call.lastText(), "Welcome to CarFix. We're currently available only in Bengaluru. I'm an automated assistant. What's the problem with your car?");
  assert.equal(call.lastSay().cache, true);

  await call.say("My Swift's brakes are squeaking");
  assert.equal(call.lastText(), 'And which year is your Swift?'); // only the missing half

  await call.say('2019');
  assert.equal(call.lastText(), 'A 2019 Swift, and brake repair. Is that right?');

  await call.say('yes');
  const q = priceFor('maruti-swift', 2019, ['BRK-SVC']);
  const l = q.lines[0];
  const quoteText = call.lastText();
  assert.equal(
    quoteText,
    `For a 2019 Swift, brake repair is about ${rupees(l.pricePaise)} rupees: parts ${rupees(l.partsPaise)}, labour ${rupees(l.labourPaise)}. ` +
      'This is an estimate. The mechanic confirms the price before starting. Shall I send the booking link to your WhatsApp?',
  );
  const allowed = new Set([l.pricePaise, l.partsPaise, l.labourPaise].map(rupees));
  for (const n of numbersIn(quoteText, 2019)) assert.ok(allowed.has(n), `${n} is not from pricing.quote`);
  assert.equal(call.lastSay().cache, false);
  assert.equal(call.lastSay().lane, 'template');
  assert.equal(call.events('call.quote.spoken').length, 1);
  assert.equal(call.mock.listInbox('cust-priya').length, 0, 'nothing is sent before consent');
  assert.equal(call.inspect().linkSent, false);

  await call.say('yes');
  const inbox = call.mock.listInbox('cust-priya');
  assert.deepEqual(inbox.map((m) => m.type), ['quote', 'booking_link']);
  assert.equal(inbox[0].lines[0].pricePaise, l.pricePaise);
  assert.equal(call.inspect().linkSent, true);
  assert.equal(call.lastText(), 'Sent. Open it to pick a time and pay by UPI. Thank you for calling CarFix. Goodbye.');
  // "Sent" only after confirm returned success.
  const confirmAt = log.findIndex((e) => e.kind === 'confirm' && e.ok);
  const sentAt = log.findIndex((e) => e.kind === 'say' && e.promptId.startsWith('link_sent'));
  assert.ok(confirmAt >= 0 && sentAt > confirmAt);
  const ended = call.ended();
  assert.equal(ended.reason, 'completed');
  assert.match(ended.caseRef, /^CF\d+/);
  const kase = call.mock.getCaseByCall(call.callId);
  assert.equal(kase.state, 'link_sent');
  assert.equal(kase.consent.promptId, 'ask_link');
});

test('drill 2: another city → not available → "no" → goodbye, out_of_area, no ticket', async () => {
  const call = newCall();
  await call.start();
  await call.say("I'm in Chennai");
  assert.equal(call.lastText(), "Sorry, CarFix isn't available there yet. We're only in Bengaluru for now. Is there anything else I can help you with?");
  await call.say('no');
  assert.equal(call.lastText(), 'Thank you for calling CarFix. Goodbye.');
  assert.equal(call.ended().reason, 'out_of_area');
  assert.equal(call.mock.listTickets().length, 0);
  assert.equal(call.ofType('handoff').length, 0);
});

test('drill 2b: saying the car is in Bengaluru puts the call back on track', async () => {
  const call = newCall();
  await call.start();
  await call.say('I live in Mysore');
  assert.equal(call.inspect().pending.kind, 'anything_else');
  await call.say('sorry, the car is in Bangalore, Koramangala');
  assert.match(call.lastText(), /^Great, we can help you in Bengaluru\. What's the problem with your car\?$/);
  await call.say('the AC is not cooling');
  assert.equal(call.lastText(), 'Which car is it, and which year?');
  assert.equal(call.ended(), null);
});

test('drill 3: a car not in the table → handoff not_found with what was said', async () => {
  const call = newCall();
  await call.start();
  await call.say("my car won't start");
  assert.equal(call.lastText(), 'Which car is it, and which year?');
  await call.say('1998 Contessa');
  const [handoff] = call.ofType('handoff');
  assert.equal(handoff.ticket.kind, 'not_found');
  assert.equal(handoff.ticket.urgent, false);
  assert.equal(handoff.ticket.packet.triggerPhrase, '1998 Contessa');
  assert.equal(handoff.ticket.packet.vehicle.carName, 'Contessa');
  assert.equal(handoff.ticket.packet.vehicle.year, 1998);
  assert.deepEqual(handoff.ticket.packet.symptoms.map((s) => s.jobCode), ['START-DIAG']);
  assert.ok(handoff.ticket.packet.transcript.some((t) => t.text === '1998 Contessa'));
  assert.match(call.lastText(), /I don't have a price for that in my list\. I'll connect you to a person on our team\. Please stay on the line\./);
  const [ticket] = call.mock.listTickets();
  assert.equal(ticket.kind, 'not_found');
  assert.equal(ticket.lastQuestion, 'Which car is it, and which year?');
  assert.equal(call.ofType('state').slice(-1)[0].value, 'holding');
});

test('drill 3b: a year the car was not made in, after one re-ask → not_found', async () => {
  const call = newCall();
  await call.start();
  await call.say('my Swift needs a general service');
  await call.say('1995');
  assert.equal(call.lastText(), 'Sorry, I need the year your Swift was made. Which year is it?');
  await call.say('1996');
  assert.equal(call.ofType('handoff')[0].ticket.kind, 'not_found');
});

test('a price question before the car and year are known gets the approved line and the question again', async () => {
  const call = newCall();
  await call.start();
  await call.say('my brakes are squeaking, how much will it cost?');
  assert.equal(call.lastText(), "I'll give you the price as soon as I know the car and year. Which car is it, and which year?");
  await call.say('how much?');
  assert.equal(call.lastText(), "I'll give you the price as soon as I know the car and year. Which car is it, and which year?");
  await call.say('Baleno 2020');
  assert.equal(call.lastText(), 'A 2020 Baleno, and brake repair. Is that right?');
});

test('drill 6: a stray "yes" before the consent question sends nothing', async () => {
  const call = newCall();
  await call.start();
  await call.say('yes');
  assert.equal(call.lastSay().promptId, 'ask_problem_again');
  await call.say('my Swift brakes squeak');
  await call.say('2019');
  await call.say('yes'); // yes to the readback: a quotation, not a link
  assert.match(call.lastSay().promptId, /^quote_fixed_one\+estimate_note\+ask_link$/);
  assert.equal(call.mock.calls.filter((c) => c.cmd === 'confirm').length, 0);
  assert.equal(call.mock.listInbox('cust-priya').length, 0);
});

test('drill 6b: after an interrupted quotation, "yes" repeats the quotation and asks again', async () => {
  const call = newCall({ playbackAcks: true });
  await call.start();
  call.played(call.lastSay());
  await call.say('my Swift brakes squeak');
  call.played(call.lastSay());
  await call.say('2019');
  call.played(call.lastSay());
  await call.say('yes');
  const quote = call.lastSay();
  assert.match(quote.promptId, /^quote_fixed_one/);
  call.played(quote, { interruptAt: 0 }); // the caller cut in during the price
  await call.say('yes');
  const again = call.lastSay();
  assert.equal(again.promptId, quote.promptId);
  assert.ok(again.genId > quote.genId);
  assert.equal(call.mock.calls.filter((c) => c.cmd === 'confirm').length, 0);
  assert.equal(call.mock.listInbox('cust-priya').length, 0);
  call.played(again);
  await call.say('yes');
  assert.equal(call.mock.listInbox('cust-priya').length, 2);
  assert.equal(call.ended().reason, 'completed');
});

test('drill 6c: an interruption after the price was heard (during the question) does not repeat it', async () => {
  const call = newCall({ playbackAcks: true });
  await call.start();
  await call.say('my Swift brakes squeak');
  await call.say('2019');
  await call.say('yes');
  const quote = call.lastSay();
  call.played(quote, { interruptAt: quote.clauses.length - 1 }); // cut off only "Shall I send…?"
  await call.say('yes');
  assert.equal(call.mock.listInbox('cust-priya').length, 2);
});

test('drill 7: stale_version on confirm → intake again, re-quote, ask again', async () => {
  const call = newCall();
  await call.start();
  await call.say('my Swift brakes squeak');
  await call.say('2019');
  await call.say('yes');
  call.mock.failNext('confirm', { error: 'stale_version', current: { caseVersion: 1 } });
  await call.say('yes');
  assert.equal(call.mock.listInbox('cust-priya').length, 0);
  assert.equal(call.mock.calls.filter((c) => c.cmd === 'quote' && !c.replay).length, 2, 're-quoted');
  assert.match(call.lastSay().promptId, /^quote_fixed_one\+estimate_note\+ask_link$/);
  assert.equal(call.ended(), null);
  await call.say('yes');
  assert.equal(call.mock.listInbox('cust-priya').length, 2);
  assert.equal(call.ended().reason, 'completed');
});

test('drill 7b: unavailable on confirm → the can\'t-confirm line, nothing confirmed, a person offered', async () => {
  const call = newCall();
  await call.start();
  await call.say('my Swift brakes squeak');
  await call.say('2019');
  await call.say('yes');
  call.mock.setUnavailable(['confirm']);
  await call.say('yes');
  assert.equal(call.lastText(), "Sorry, I can't confirm that right now. Shall I connect you to a person on our team?");
  assert.equal(call.inspect().linkSent, false);
  assert.equal(call.mock.listInbox('cust-priya').length, 0);
  assert.ok(!call.texts().some((t) => /^Sent\./.test(t)));
  await call.say('no');
  assert.equal(call.lastText(), 'Is there anything else I can help you with?');
});

test('drill 7c: the app down at quote time → can\'t confirm, and no price is spoken', async () => {
  const call = newCall();
  await call.start();
  await call.say('my Swift brakes squeak');
  await call.say('2019');
  call.mock.setUnavailable(['quote']);
  await call.say('yes');
  assert.equal(call.lastSay().promptId, 'cant_confirm+offer_person');
  assert.ok(!call.texts().some((t) => /rupees/.test(t)));
});

test('drill 8: "also the AC" → two lines and a total; "not Swift, Baleno" → readback again', async () => {
  const call = newCall();
  await call.start();
  await call.say("My Swift's brakes are squeaking");
  await call.say('2019');
  await call.say('also the AC is not cooling');
  assert.equal(call.lastText(), 'A 2019 Swift, and brake repair and AC service. Is that right?');
  await call.say('yes');
  const q = priceFor('maruti-swift', 2019, ['BRK-SVC', 'AC-SVC']);
  const [brk, ac] = q.lines;
  assert.equal(
    call.lastText(),
    'Here is the estimate for your 2019 Swift. ' +
      `Brake repair is about ${rupees(brk.pricePaise)} rupees: parts ${rupees(brk.partsPaise)}, labour ${rupees(brk.labourPaise)}. ` +
      `AC service is about ${rupees(ac.pricePaise)} rupees: parts ${rupees(ac.partsPaise)}, labour ${rupees(ac.labourPaise)}. ` +
      `The total is about ${rupees(q.totalPaise)} rupees. ` +
      'This is an estimate. The mechanic confirms the price before starting. Shall I send the booking link to your WhatsApp?',
  );
  assert.equal(q.totalPaise, brk.pricePaise + ac.pricePaise);

  await call.say('not Swift, Baleno');
  assert.equal(call.lastText(), 'A 2019 Baleno, and brake repair and AC service. Is that right?');
  assert.deepEqual(call.inspect().corrections.find((c) => c.what === 'car'), { what: 'car', from: 'Maruti Swift', to: 'Maruti Baleno', turnSeq: 5 });
  await call.say('yes');
  await call.say('yes');
  const [quoteMsg] = call.mock.listInbox('cust-priya');
  assert.equal(quoteMsg.car.id, 'maruti-baleno');
  assert.equal(quoteMsg.totalPaise, priceFor('maruti-baleno', 2019, ['BRK-SVC', 'AC-SVC']).totalPaise);
  const kase = call.mock.getCaseByCall(call.callId);
  assert.ok(kase.caseVersion >= 3, 'every change of facts was sent to the app');
});

test('a job that needs a check is quoted as the visit fee and a range', async () => {
  const call = newCall();
  await call.start();
  await call.say('my Creta is overheating');
  await call.say('2021');
  await call.say('yes');
  const l = priceFor('hyundai-creta', 2021, ['COOL-DIAG']).lines[0];
  assert.equal(
    call.lastText(),
    `A mechanic needs to check this first. The visit fee is 200 rupees, and repairs like this usually cost between ${rupees(l.lowPaise)} and ${rupees(l.highPaise)}. ` +
      'You get the exact price before any work. This is an estimate. The mechanic confirms the price before starting. Shall I send the booking link to your WhatsApp?',
  );
});

test('a fixed job and a check together: lines, then the fixed total and the visit fee', async () => {
  const call = newCall();
  await call.start();
  await call.say('my Swift brakes squeak and it is overheating');
  await call.say('2019');
  await call.say('yes');
  const q = priceFor('maruti-swift', 2019, ['BRK-SVC', 'COOL-DIAG']);
  assert.match(call.lastText(), new RegExp(`The fixed jobs come to about ${rupees(q.totalPaise)} rupees, and the visit fee for the check is 200 rupees\\.`));
  const allowed = new Set([q.totalPaise, 20000, ...q.lines.flatMap((l) => [l.pricePaise, l.partsPaise, l.labourPaise, l.lowPaise, l.highPaise])].filter(Number.isInteger).map(rupees));
  for (const n of numbersIn(call.lastText(), 2019)) assert.ok(allowed.has(n), `${n} is not from pricing.quote`);
});

test('declining the link: nothing sent, "anything else?", then goodbye', async () => {
  const call = newCall();
  await call.start();
  await call.say('my Swift brakes squeak');
  await call.say('2019');
  await call.say('yes');
  await call.say('no thanks');
  assert.equal(call.lastText(), "Okay, I won't send anything. Is there anything else I can help you with?");
  await call.say('no');
  assert.equal(call.ended().reason, 'declined');
  assert.equal(call.mock.listInbox('cust-priya').length, 0);
});

test('an approved answer to a question keeps the place in the call', async () => {
  const call = newCall();
  await call.start();
  await call.say('are you a robot?');
  assert.equal(call.lastText(), "I'm CarFix's automated assistant. I can connect you to a person on our team anytime. What's the problem with your car?");
  await call.say('my Swift brakes squeak');
  await call.say('2019');
  await call.say('yes');
  await call.say('is the visit free?');
  assert.equal(call.lastText(), 'The visit fee is 200 rupees. You pay it by UPI on the booking link. Shall I send the booking link to your WhatsApp?');
  await call.say('will the price change?');
  assert.match(call.lastText(), /^The price I give is an estimate\..*Shall I send the booking link to your WhatsApp\?$/);
  await call.say('yes');
  assert.equal(call.mock.listInbox('cust-priya').length, 2);
});

/* ---------- review fix 3: no default amount when the policy is missing ---------- */

test('fix 3a: the policy failed at the start: it is fetched again when the fee is asked for', async () => {
  const mock = createAppMock({ clock, seed: 'demo' });
  mock.failNext('getPolicy', 'unavailable');
  const call = newCall({ mock });
  await call.start();
  await call.say('is the visit free?');
  assert.equal(call.lastText(), "The visit fee is 200 rupees. You pay it by UPI on the booking link. What's the problem with your car?");
  assert.equal(mock.calls.filter((c) => c.cmd === 'getPolicy').length, 2);
});

test('fix 3b: the policy cannot be had at all: "I can\'t confirm that right now", never "0 rupees"', async () => {
  const mock = createAppMock({ clock, seed: 'demo' });
  mock.setUnavailable(['getPolicy']);
  const call = newCall({ mock });
  await call.start();
  await call.say('is the visit free?');
  assert.equal(call.lastText(), "Sorry, I can't confirm that right now. What's the problem with your car?");
  assert.ok(!call.texts().some((t) => /\b0 rupees/.test(t)));
});

test('fix 3c: a quotation that needs a check takes the fee from the quote, even without the policy', async () => {
  const mock = createAppMock({ clock, seed: 'demo' });
  mock.setUnavailable(['getPolicy']);
  const call = newCall({ mock });
  await call.start();
  await call.say('my Creta is overheating');
  await call.say('2021');
  await call.say('yes');
  assert.match(call.lastText(), /^A mechanic needs to check this first\. The visit fee is 200 rupees,/);
});

test('fix 3d: a check with no fee from the quote or the policy → can\'t confirm, and a person takes over', async () => {
  const mock = createAppMock({ clock, seed: 'demo' });
  const quote = mock.quote;
  mock.quote = (arg) => ({ ...quote(arg), visitFeePaise: 0 });
  mock.setUnavailable(['getPolicy']);
  const call = newCall({ mock });
  await call.start();
  await call.say('my Creta is overheating');
  await call.say('2021');
  await call.say('yes');
  assert.equal(call.lastText(), "Sorry, I can't confirm that right now. I'll connect you to a person on our team. Please stay on the line.");
  assert.equal(call.ofType('handoff')[0].ticket.packet.reason, 'no_visit_fee');
  assert.ok(!call.texts().some((t) => /rupees/.test(t)), 'no amount is said');
});

test('fix 3e: a late cancel with no policy cannot state the cut-off: can\'t confirm, offer a person', async () => {
  const mock = createAppMock({ clock, seed: 'demo' });
  mock.addVisit({ customerId: 'cust-meena', carName: 'Hyundai i20', start: { dayOffset: 0, hour: 14 } });
  mock.setUnavailable(['getPolicy']);
  const call = createTextCall({ phone: '+919800000003', clock, mock });
  await call.start();
  await call.say('please cancel my visit');
  assert.equal(call.lastText(), "I see a visit for your i20 today, between 2 and 4. Sorry, I can't confirm that right now. Shall I connect you to a person on our team?");
});

/* ---------- review fix 4: money said in words is not the car's year ---------- */

const { spokenYear, readRules } = require('../server/voice/lane-cascade');

test('fix 4a: "two thousand rupees is okay" at the consent question sends the link and keeps the year', async () => {
  const call = newCall();
  await call.start();
  await call.say('my Swift brakes squeak');
  await call.say('2019');
  await call.say('yes');
  await call.say('two thousand rupees is okay');
  assert.equal(call.inspect().facts.year, 2019);
  assert.equal(call.mock.listInbox('cust-priya').length, 2);
  assert.equal(call.ended().reason, 'completed');
});

test('fix 4b: a spoken year counts where we asked for it, or with the car or "model"', async () => {
  const call = newCall();
  await call.start();
  await call.say('my Swift brakes squeak');
  await call.say('twenty nineteen');
  assert.equal(call.lastText(), 'A 2019 Swift, and brake repair. Is that right?');
  await call.say('yes');
  await call.say('sorry, it is a twenty eighteen model');
  assert.equal(call.lastText(), 'A 2018 Swift, and brake repair. Is that right?');

  const other = newCall();
  await other.start();
  await other.say('my twenty nineteen Swift brakes squeak');
  assert.equal(other.lastText(), 'A 2019 Swift, and brake repair. Is that right?');
});

test('fix 4c: spoken years: money and units are never years; untagged ones need context', () => {
  const at = NOW;
  assert.equal(spokenYear('two thousand rupees', at, { anywhere: true }), null);
  assert.equal(spokenYear('twenty twenty kilometres', at, { anywhere: true }), null);
  assert.equal(spokenYear('under two thousand', at, { anywhere: true }), null);
  assert.equal(spokenYear('twenty nineteen', at), null, 'untagged, and nobody asked');
  assert.equal(spokenYear('twenty nineteen', at, { anywhere: true }), 2019);
  assert.equal(spokenYear('a twenty nineteen model', at), 2019);
  assert.equal(spokenYear('two thousand and eighteen', at, { anywhere: true }), 2018);
  assert.equal(spokenYear('twenty twenty one', at, { anywhere: true }), 2021);
  assert.equal(spokenYear('twenty eighteen not twenty nineteen', at, { anywhere: true }), 2018);
  assert.equal(readRules('two thousand rupees is okay', { phase: 'consent', nowMs: at }).year, null);
  assert.equal(readRules('twenty nineteen', { phase: 'vehicle', nowMs: at }).year, 2019);
});
