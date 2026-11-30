'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers');
const pricing = require('../server/pricing');
const { slotText } = require('../server/phrases');

const at = (istHour, istMinute = 0) => new Date(Date.UTC(2026, 11, 1, istHour, istMinute) - 5.5 * 3600 * 1000);

test('Three different garages, labels that are all true, sorted by price', () => {
  for (const zone of ['south', 'east', 'north', 'west', 'central', null]) {
    const q = pricing.buildQuote({ code: 'BRK-SVC', segment: 'sedan', zone, lang: 'en', now: at(11) });
    assert.equal(q.options.length, 3);
    assert.equal(new Set(q.options.map((o) => o.garageId)).size, 3, `zone ${zone}`);
    assert.deepEqual(q.options.map((o) => o.n), [1, 2, 3]);
    const prices = q.options.map((o) => o.price);
    assert.deepEqual(prices, [...prices].sort((a, b) => a - b));
    for (const tag of ['cheapest', 'best_rated', 'earliest']) {
      assert.ok(q.options.some((o) => o.tags.includes(tag)), `zone ${zone} has no ${tag}`);
    }
    const cheapest = q.options.filter((o) => o.tags.includes('cheapest'));
    assert.ok(cheapest.every((o) => o.price === Math.min(...prices)));
    assert.equal(q.options.filter((o) => o.suggested).length, 1);
  }
});

test('Bigger cars cost more; prices are rounded to easy numbers', () => {
  const small = pricing.estimateRange('GEN-SVC', 'hatchback');
  const big = pricing.estimateRange('GEN-SVC', 'suv');
  assert.ok(big.low > small.low && big.high > small.high);
  for (const n of [small.low, small.high, big.low, big.high]) assert.equal(n % 50, 0);
});

test('Jobs that need inspection carry a visit fee; fixed jobs do not', () => {
  assert.equal(pricing.buildQuote({ code: 'ENG-DIAG', segment: 'hatchback', zone: 'south', lang: 'en' }).fee, 299);
  assert.equal(pricing.buildQuote({ code: 'WASH', segment: 'hatchback', zone: 'south', lang: 'en' }).fee, 0);
});

test('Appointment slots respect each garage\'s notice, in Bangalore time', () => {
  assert.deepEqual(pricing.earliestSlot(at(11), 2), { dayOffset: 0, startHour: 13, waitHours: 2 });
  assert.equal(pricing.earliestSlot(at(18, 30), 2).dayOffset, 1);
  assert.equal(pricing.earliestSlot(at(18, 30), 2).startHour, 9);
  assert.equal(slotText('en', 0, 15), 'today, 3 to 5 pm');
  assert.equal(slotText('en', 1, 11), 'tomorrow, 11 am to 1 pm');
  assert.equal(slotText('hi', 0, 17), 'आज शाम 5 से 7 बजे');
  assert.equal(slotText('te', 1, 9), 'రేపు ఉదయం 9 నుండి 11 గంటల వరకు');
});

test('Names are spoken in the caller\'s script when we know them', () => {
  const car = { name: 'Hyundai Creta' };
  assert.equal(pricing.spokenCar(car, 'kn'), 'ಕ್ರೆಟಾ');
  assert.equal(pricing.spokenCar(car, 'te'), 'క్రెటా');
  assert.equal(pricing.spokenCar(car, 'en'), 'Hyundai Creta');
  assert.equal(pricing.spokenCar({ name: 'Skoda Rapid' }, 'hi'), 'Skoda Rapid');
});

test('"Cheapest", "earliest" and "the second one" find the right garage', () => {
  const q = pricing.buildQuote({ code: 'GEN-SVC', segment: 'hatchback', zone: 'east', lang: 'en', now: at(11) });
  assert.ok(pricing.optionFor(q, 'cheapest').tags.includes('cheapest'));
  assert.ok(pricing.optionFor(q, 'earliest').tags.includes('earliest'));
  assert.equal(pricing.optionFor(q, 'option_2').n, 2);
  assert.equal(pricing.optionFor(q, 'suggested').n, q.suggestedN);
  assert.equal(pricing.optionFor(q, null), null);
});
