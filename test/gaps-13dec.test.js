'use strict';

// The gaps found by the edge-case audit of 13 Dec 2026, and the three-language setting.

const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../server/config');
const { call, bookings, play, customer, booked } = require('./helpers');
const brain = require('../server/brain');

test('Only English, Hindi and Tamil: another language is told once, and the call keeps its language', async () => {
  const before = config.languages;
  config.languages = ['en', 'hi', 'ta'];
  try {
    assert.equal(call.getCall(call.startCall({ lang: 'kn' }).callId).lang, 'en', 'a call cannot start in Kannada');
    const r = await play('en', ['ನನ್ನ ಕಾರಿನ ಬ್ರೇಕ್ ತುಂಬಾ ಶಬ್ದ ಮಾಡುತ್ತಿದೆ ದಯವಿಟ್ಟು ಸಹಾಯ ಮಾಡಿ']);
    assert.match(r.say, /^Sorry, I can talk in English, Hindi or Tamil\./);
    assert.equal(call.getCall(r.callId).lang, 'en');
    const ta = await play('ta', ['என் கார் ஏசி வேலை செய்யல']);
    assert.equal(call.getCall(ta.callId).lang, 'ta', 'Tamil still works');
  } finally {
    config.languages = before;
  }
});

test('Gap 4: the same car already booked is said before the offer; the same time is never booked twice', async () => {
  const who = customer().customer;
  const first = await play('en', ['my AC is not cooling', 'Swift', 'Koramangala', 'yes'], { customer: who });
  assert.ok(booked(first));
  const again = await play('en', ['my AC is not cooling', 'Swift', 'Koramangala'], { customer: who });
  assert.match(again.say, /^You already have a visit for your .*Swift/);
  const twice = await call.handleTurn(again.callId, 'yes');
  const mine = bookings.bookingsForCustomer(who.id).filter((b) => b.status !== 'cancelled');
  if (twice.agent.booking) {
    // A different free time was offered, so a second visit is allowed.
    assert.notDeepEqual(bookings.getBooking(twice.agent.booking.id).slot, bookings.getBooking(first.agent.booking.id).slot);
  } else {
    assert.match(twice.say, /already booked for your/);
    assert.equal(mine.length, 1);
  }
});

test('Gap 5: moving or cancelling from a number we do not know goes to the desk', async () => {
  const r = await play('en', ['I want to cancel my booking for the mechanic visit']);
  assert.equal(r.agent.handoffReason, 'manage_other');
  assert.match(r.say, /cannot see a booking on this number/);
});

test('Gap 3: silence and noise never count toward the turn limit', async () => {
  const r = await play('en', ['', 'hmm', '']);
  assert.equal(call.getCall(r.callId).turns, 0);
});

test('Gap 8: compact output carries all six flags back', () => {
  const raw = brain.expandCompact({ lang: 'en', flags: ['emergency', 'complex'], jobs: [], conf: 'low', intent: 'answer' });
  for (const f of ['emergency', 'complaint', 'complex', 'wants_human', 'frustrated', 'repeat']) assert.equal(typeof raw[f], 'boolean', f);
  assert.equal(raw.emergency, true);
  assert.equal(raw.complex, true);
  assert.equal(raw.wants_human, false);
  assert.equal(brain.sanitize(raw).complex, true);
});

test('Live 13 Dec: a complaint about repeating gets a short answer first, never the same words again; "repeat" still repeats', async () => {
  const r = await play('en', ['hmm', 'why do you keep asking the same thing']);
  const lines = call.getCall(r.callId).replies.map((x) => x.text);
  assert.notEqual(lines.at(-1), lines.at(-2), 'not word for word');
  assert.match(r.say, /^Sorry/, 'it answers the complaint first');
  const again = await play('en', ['hmm', 'say that again']);
  assert.doesNotMatch(again.say, /^Sorry, I just need this one detail/, 'asked to repeat: the same question');
});

test('Live 13 Dec 14:00: three English-letter words never switch a Tamil call to Hindi; Tamil in English letters switches back', async () => {
  const before = config.languages;
  config.languages = ['en', 'hi', 'ta'];
  try {
    const first = call.startCall({ lang: 'ta' });
    await call.handleTurn(first.callId, 'Alone phone nahi', 'hi');
    assert.equal(call.getCall(first.callId).lang, 'ta', '"Alone phone nahi" keeps Tamil');
    const hi = call.startCall({ lang: 'hi' });
    await call.handleTurn(hi.callId, 'Unakku enna pesurennu theriyudha? Ethukku Hindi la pesura?', 'hi');
    assert.equal(call.getCall(hi.callId).lang, 'ta', 'Tamil in English letters: back to Tamil');
    const en = call.startCall({ lang: 'en' });
    await call.handleTurn(en.callId, 'mera gaadi start nahi ho raha hai', 'en');
    assert.equal(call.getCall(en.callId).lang, 'hi', 'Hindi in English letters: Hindi');
  } finally {
    config.languages = before;
  }
});
