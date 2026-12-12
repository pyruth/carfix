'use strict';

// The V2 price table and the one quotation worked out from it (server/pricing.js).
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers');
const pricing = require('../server/pricing');

const { catalogue, CARS } = pricing;
// Noon in Bangalore on 12 December 2026.
const NOW = new Date('2026-12-12T06:30:00Z');
const quote = (input) => pricing.quote({ now: NOW, ...input });
const SCRIPTS = { hi: /[ऀ-ॿ]/, kn: /[ಀ-೿]/, ta: /[஀-௿]/, te: /[ఀ-౿]/ };

test('The job list is unchanged: its codes feed the V1 model schema', () => {
  // Six check jobs added in December 2026 (docs/edge-cases-plan.md row 9), each in front of the job it is more specific than.
  assert.deepEqual(pricing.JOB_CODES, [
    'BRK-SVC', 'CLUTCH', 'AC-SMELL', 'AC-SVC', 'BAT-REPL', 'START-DIAG', 'SUSP-DIAG', 'TYRE-PUNC', 'TYRE-REPL',
    'COOL-DIAG', 'BODY-LEAK', 'DENT', 'WASH', 'GLASS-DIAG', 'INFO-DIAG', 'RODENT', 'LOCK-DIAG', 'ELEC-MINOR', 'ENG-DIAG', 'GEN-SVC', 'GEN-INSPECT',
  ]);
});

test('Every fixed job splits into parts and labour that add up to its range; inspections have only a range', () => {
  for (const job of catalogue.jobs) {
    if (job.kind === 'fixed') {
      assert.equal(job.parts[0] + job.labour[0], job.range[0], job.code);
      assert.equal(job.parts[1] + job.labour[1], job.range[1], job.code);
      for (const [low, high] of [job.parts, job.labour]) assert.ok(low > 0 && low <= high, job.code);
    } else {
      assert.equal(job.kind, 'inspect');
      assert.equal(job.parts, undefined, job.code);
      assert.equal(job.labour, undefined, job.code);
    }
  }
});

test('About 60 cars, each with an id, make, years, fuels, size and names in all four scripts', () => {
  assert.ok(CARS.length >= 60, `${CARS.length} cars`);
  assert.equal(new Set(CARS.map((c) => c.id)).size, CARS.length, 'ids are unique');
  for (const car of CARS) {
    assert.equal(car.id, car.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), car.name);
    assert.ok(car.make, car.name);
    assert.ok(Object.keys(catalogue.segments).includes(car.segment), car.name);
    const [from, to] = car.years;
    assert.ok(Number.isInteger(from) && Number.isInteger(to) && from >= 1980 && from <= to && to <= 2026, car.name);
    assert.ok(car.fuels.length && car.fuels.every((f) => ['petrol', 'diesel', 'cng', 'electric'].includes(f)), car.name);
    for (const [lang, script] of Object.entries(SCRIPTS)) assert.ok(car.aliases.some((a) => script.test(a)), `${car.name} has no ${lang} name`);
  }
});

test('Age bands are in order and start at a factor of 1', () => {
  const bands = catalogue.ageBands;
  assert.equal(bands[0].factor, 1);
  for (let i = 1; i < bands.length; i++) assert.ok(bands[i].upTo > bands[i - 1].upTo && bands[i].factor >= bands[i - 1].factor);
});

test('A quote worked out by hand: a 2019 Swift in Bengaluru, brakes plus an engine check', () => {
  // Factor: hatchback 1 x Bengaluru 1.05 x 7 years old 1.1 = 1.155.
  // Brake parts 2,000 x 1.155 = 2,310 -> 2,300; labour 1,000 x 1.155 = 1,155 -> 1,200.
  const q = quote({ carId: 'maruti-swift', year: 2019, jobCodes: ['BRK-SVC', 'ENG-DIAG'] });
  assert.deepEqual(q, {
    ok: true,
    car: { id: 'maruti-swift', name: 'Maruti Swift', segment: 'hatchback' },
    year: 2019,
    lines: [
      { code: 'BRK-SVC', kind: 'fixed', partsPaise: 230000, labourPaise: 120000, pricePaise: 350000, lowPaise: 210000, highPaise: 490000 },
      { code: 'ENG-DIAG', kind: 'inspect', partsPaise: null, labourPaise: null, pricePaise: null, lowPaise: 170000, highPaise: 1050000 },
    ],
    visitFeePaise: 29900,
    totalPaise: 350000,
    hasInspect: true,
  });
});

test('Older cars, bigger cars and dearer cities cost more', () => {
  const price = (input) => quote({ jobCodes: ['GEN-SVC'], ...input }).lines[0].pricePaise;
  const city = (year) => price({ carId: 'honda-city', year });
  assert.ok(city(2024) < city(2018) && city(2018) < city(2012), 'age 2 < 8 < 14 years');
  assert.equal(city(2021), city(2026), 'up to 5 years old is one band');
  assert.ok(price({ carId: 'hyundai-creta', year: 2022 }) > price({ carId: 'hyundai-i20', year: 2022 }), 'SUV > hatchback');
  assert.ok(price({ carId: 'maruti-swift', year: 2022, city: 'mumbai' }) > price({ carId: 'maruti-swift', year: 2022, city: 'chennai' }));
});

test('Every amount is whole paise, easy to say, and the price sits inside the range', () => {
  const codes = catalogue.jobs.map((j) => j.code);
  for (const [carId, year] of [['maruti-alto', 2025], ['honda-city', 2017], ['toyota-fortuner', 2010]]) {
    const q = quote({ carId, year, jobCodes: codes });
    assert.equal(q.ok, true);
    for (const line of q.lines) {
      for (const k of ['partsPaise', 'labourPaise', 'pricePaise', 'lowPaise', 'highPaise']) {
        if (line[k] === null) continue;
        assert.ok(Number.isSafeInteger(line[k]) && line[k] % 5000 === 0, `${carId} ${line.code} ${k} = ${line[k]}`);
      }
      assert.ok(line.lowPaise <= line.highPaise);
      if (line.kind === 'fixed') {
        assert.equal(line.pricePaise, line.partsPaise + line.labourPaise);
        assert.ok(line.lowPaise <= line.pricePaise && line.pricePaise <= line.highPaise, `${carId} ${line.code}`);
      } else {
        assert.deepEqual([line.partsPaise, line.labourPaise, line.pricePaise], [null, null, null]);
      }
    }
    assert.equal(q.totalPaise, q.lines.filter((l) => l.kind === 'fixed').reduce((s, l) => s + l.pricePaise, 0));
  }
});

test('Only inspections: no total, but the visit fee is there', () => {
  const q = quote({ carId: 'tata-nexon', year: 2020, jobCodes: ['ENG-DIAG', 'COOL-DIAG'] });
  assert.equal(q.totalPaise, null);
  assert.equal(q.hasInspect, true);
  assert.equal(q.visitFeePaise, catalogue.inspectionFee * 100);
  assert.equal(quote({ carId: 'tata-nexon', year: 2020, jobCodes: ['WASH'], visitFeePaise: 0 }).visitFeePaise, 0);
  assert.equal(quote({ carId: 'tata-nexon', year: 2020, jobCodes: ['WASH'] }).hasInspect, false);
  assert.throws(() => quote({ carId: 'tata-nexon', year: 2020, jobCodes: ['WASH'], visitFeePaise: 299.5 }), TypeError);
});

test('Anything not in the table is not_found, so the call goes to a person', () => {
  const nf = (what) => ({ ok: false, error: 'not_found', what });
  assert.deepEqual(quote({ carId: 'skoda-octavia', year: 2020, jobCodes: ['WASH'] }), nf('car'));
  assert.deepEqual(quote({ carId: '', year: 2020, jobCodes: ['WASH'] }), nf('car'));
  assert.deepEqual(quote({ carId: 'hyundai-creta', year: 2014, jobCodes: ['WASH'] }), nf('year'), 'before the Creta was sold');
  assert.deepEqual(quote({ carId: 'volkswagen-polo', year: 2024, jobCodes: ['WASH'] }), nf('year'), 'after the Polo stopped');
  assert.deepEqual(quote({ carId: 'maruti-swift', year: 2027, jobCodes: ['WASH'] }), nf('year'), 'after the Swift\'s own years');
  assert.deepEqual(quote({ carId: 'maruti-swift', year: '2019', jobCodes: ['WASH'] }), nf('year'), 'a number, not text');
  assert.deepEqual(quote({ carId: 'maruti-swift', year: 2019, jobCodes: [] }), nf('job'));
  assert.deepEqual(quote({ carId: 'maruti-swift', year: 2019, jobCodes: ['WASH', 'TURBO'] }), nf('job'));
  assert.deepEqual(quote({ carId: 'maruti-swift', year: 2019, jobCodes: ['WASH'], city: 'other' }), nf('city'));
  assert.equal(quote({ carId: 'maruti-swift', year: 2026, jobCodes: ['WASH'] }).ok, true, 'this year is fine');
});

test('One bound for model years: up to next year in India time, and never past the car\'s own years', () => {
  const rules = require('../server/rules');
  // In mid-2025 the newest model year is 2026. The Swift is sold up to 2026, the Polo stopped in 2022.
  const mid2025 = new Date('2025-06-01T06:00:00Z');
  assert.equal(pricing.latestModelYear(mid2025), 2026);
  const at2025 = (carId, year) => pricing.quote({ carId, year, jobCodes: ['WASH'], now: mid2025 });
  assert.equal(at2025('maruti-swift', 2026).ok, true, 'a next-year model of a car still on sale is quoted');
  assert.equal(at2025('maruti-swift', 2026).lines[0].pricePaise, at2025('maruti-swift', 2025).lines[0].pricePaise, 'priced as a new car');
  assert.equal(at2025('volkswagen-polo', 2026).what, 'year', 'not for a car that ended earlier');
  // A year later than next year is never quoted, even inside the car's years.
  const mid2024 = new Date('2024-06-01T06:00:00Z');
  assert.equal(pricing.quote({ carId: 'maruti-swift', year: 2025, jobCodes: ['WASH'], now: mid2024 }).ok, true);
  assert.equal(pricing.quote({ carId: 'maruti-swift', year: 2026, jobCodes: ['WASH'], now: mid2024 }).what, 'year');
  // Hearing a year and quoting for it use the same bound.
  for (const now of [mid2024, mid2025, NOW]) {
    const latest = pricing.latestModelYear(now);
    assert.equal(rules.detectYear(rules.normalize(`${latest} model`), now), latest);
    assert.equal(rules.detectYear(rules.normalize(`${latest + 1} model`), now), null);
  }
  // The year turns at midnight in India: 18:30 UTC on 31 December.
  assert.equal(pricing.latestModelYear(new Date('2026-12-31T18:29:00Z')), 2027);
  assert.equal(pricing.latestModelYear(new Date('2026-12-31T18:31:00Z')), 2028);
});

test('A car turns a year older at midnight in India, not in London', () => {
  const at = (iso) => pricing.quote({ carId: 'maruti-swift', year: 2021, jobCodes: ['WASH'], now: new Date(iso) }).lines[0].pricePaise;
  // 18:00 UTC on 31 Dec is 11:30 pm in India (5 years old); 19:00 UTC is 12:30 am on 1 Jan (6 years old).
  assert.ok(at('2026-12-31T19:00:00Z') > at('2026-12-31T18:00:00Z'));
});

test('Same input, same quote; a job said twice is quoted once', () => {
  const input = { carId: 'kia-seltos', year: 2021, jobCodes: ['AC-SVC', 'DENT', 'AC-SVC'] };
  assert.deepEqual(quote(input), quote(input));
  assert.deepEqual(quote(input).lines.map((l) => l.code), ['AC-SVC', 'DENT']);
});

test('findCar takes an id or a name, nothing looser', () => {
  assert.equal(pricing.findCar('maruti-swift').name, 'Maruti Swift');
  assert.equal(pricing.findCar('Maruti Swift').id, 'maruti-swift');
  assert.equal(pricing.findCar('honda wr-v').id, 'honda-wr-v');
  assert.equal(pricing.findCar('Mahindra XUV700').id, 'mahindra-xuv700');
  assert.equal(pricing.findCar('swift'), null, 'an alias is for the rules, not for findCar');
  assert.equal(pricing.findCar(''), null);
  assert.equal(pricing.findCar(null), null);
});

test('V1 estimates and spoken names are unchanged; new cars are spoken in the caller\'s script', () => {
  assert.deepEqual(pricing.estimateRange('GEN-SVC', 'hatchback'), { low: 2800, high: 4200 });
  assert.deepEqual(pricing.estimateRange('BRK-SVC', 'suv', 'bengaluru'), { low: 2700, high: 6400 });
  assert.equal(pricing.spokenCar({ name: 'Hyundai Creta' }, 'kn'), 'ಕ್ರೆಟಾ');
  assert.equal(pricing.spokenCar({ name: 'Maruti Celerio' }, 'ta'), 'செலிரியோ');
  assert.equal(pricing.spokenCar({ name: 'Mahindra XUV700' }, 'hi'), 'एक्सयूवी 700');
});
