'use strict';

// The part-level price list (server/data/parts.json, built by scripts/build-parts.js)
// and its lookups (server/parts.js). Prices are estimates by rule, not real prices.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const parts = require('../server/parts');
const catalogue = require('../server/data/catalogue.json');

const ROOT = path.join(__dirname, '..');
const FILE = path.join(ROOT, 'server', 'data', 'parts.json');
const GENERATOR = path.join(ROOT, 'scripts', 'build-parts.js');
const { data } = parts;
const TYPES = new Map(data.partTypes.map((t) => [t.id, t]));
const PARTS = new Map(data.parts.map((p) => [p.id, p]));
const GROUPS = new Map(data.groups.map((g) => [g.id, g]));
const SIZES = ['micro', 'small', 'compact', 'mid', 'large', 'full'];
const TIERS = ['value', 'mainstream', 'premium', 'luxury', 'flagship'];
const FUELS = ['petrol', 'diesel', 'cng', 'hybrid', 'electric'];
const priceIn = (group, type) => PARTS.get(group.parts.find((id) => PARTS.get(id).type === type))?.price;
const applies = (t, g) => t.fuels.includes(g.fuel) && (!t.needs || g.fuel === 'diesel' || g.turbo);

test('The generator is deterministic and the checked-in file is its output', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carfix-parts-'));
  try {
    const run = (name) => {
      const out = path.join(dir, name);
      execFileSync(process.execPath, [GENERATOR, out], { stdio: 'pipe' });
      return fs.readFileSync(out);
    };
    const first = run('a.json');
    const second = run('b.json');
    assert.ok(first.equals(second), 'two runs give the same bytes');
    assert.ok(first.equals(fs.readFileSync(FILE)), 'server/data/parts.json is up to date: run node scripts/build-parts.js');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('The file says its prices are estimates, and stays under the size limit', () => {
  assert.match(data._note, /^ESTIMATED/);
  assert.match(data._note, /Not real market, dealer or manufacturer prices/);
  assert.equal(data.currency, 'INR');
  assert.deepEqual(data.years, [2006, 2026]);
  const size = fs.statSync(FILE).size;
  assert.ok(size < 700 * 1024, `${Math.round(size / 1024)} KB`);
  // Ids are CarFix's own internal format, not maker part numbers.
  for (const p of data.parts) assert.match(p.id, /^[A-Z0-9]{3}-\d{3}$/);
  for (const g of data.groups) assert.match(g.id, /^G-\d{3}$/);
});

test('Every car in the catalogue is in the parts table with the same id', () => {
  const ids = new Set(data.cars.map((c) => c.id));
  for (const car of [...catalogue.cars, ...catalogue.moreCars]) assert.ok(ids.has(car.id), car.id);
  assert.equal(ids.size, data.cars.length, 'car ids are unique');
});

test('Job codes are the catalogue\'s, and part types only use those', () => {
  // The catalogue may have check jobs with no parts (the December 2026 extras: AC smell, water leak...).
  const catalogueCodes = catalogue.jobs.map((j) => j.code);
  assert.deepEqual(data.jobCodes, catalogueCodes.filter((c) => data.jobCodes.includes(c)));
  for (const job of catalogue.jobs.filter((j) => !data.jobCodes.includes(j.code))) assert.equal(job.kind, 'inspect', `${job.code} has no parts, so it must be a check job`);
  const codes = new Set(data.jobCodes);
  for (const t of data.partTypes) {
    for (const code of [...t.jobs, ...t.routine]) assert.ok(codes.has(code), `${t.id}: ${code}`);
    for (const code of t.routine) assert.ok(t.jobs.includes(code), `${t.id}: routine ${code} is also in jobs`);
    assert.ok(t.fuels.length && t.fuels.every((f) => FUELS.includes(f)), t.id);
  }
  assert.ok(data.partTypes.length >= 100 && data.partTypes.length <= 135, `${data.partTypes.length} part types`);
});

test('Every fit points to a group of its fuel, and every group to existing parts', () => {
  for (const car of data.cars) {
    assert.ok(car.generations.length, car.id);
    for (const g of car.generations) {
      assert.ok(Object.keys(g.fits).length, `${car.id} ${g.years}`);
      for (const [fuel, groupId] of Object.entries(g.fits)) {
        assert.ok(FUELS.includes(fuel), `${car.id}: ${fuel}`);
        const group = GROUPS.get(groupId);
        assert.ok(group, `${car.id} ${g.years} ${fuel}: ${groupId}`);
        assert.equal(group.fuel, fuel, `${car.id} ${g.years} ${fuel}`);
      }
    }
  }
  for (const group of data.groups) {
    for (const id of group.parts) assert.ok(PARTS.has(id), `${group.id}: ${id}`);
  }
  for (const p of data.parts) assert.ok(TYPES.has(p.type), p.id);
});

test('Each group has exactly one part per part type that fits its fuel, and none that do not', () => {
  for (const group of data.groups) {
    const types = group.parts.map((id) => PARTS.get(id).type);
    assert.equal(new Set(types).size, types.length, `${group.id} repeats a part type`);
    const expected = data.partTypes.filter((t) => applies(t, group)).map((t) => t.id);
    assert.deepEqual([...types].sort(), [...expected].sort(), group.id);
  }
  // Spelled out for the cases that matter most.
  const electric = data.groups.filter((g) => g.fuel === 'electric');
  assert.ok(electric.length);
  for (const g of electric) {
    for (const type of ['clutch-plate', 'engine-oil', 'spark-plug', 'oil-filter', 'battery', 'silencer']) assert.equal(priceIn(g, type), undefined, `${g.id} has ${type}`);
    for (const type of ['battery-12v-aux', 'on-board-charger', 'charge-port', 'reduction-gear-oil', 'brake-vacuum-pump', 'traction-coolant']) assert.ok(priceIn(g, type) > 0, `${g.id} lacks ${type}`);
  }
  for (const g of data.groups.filter((x) => x.fuel === 'diesel')) {
    assert.equal(priceIn(g, 'spark-plug'), undefined, g.id);
    for (const type of ['glow-plug', 'turbocharger', 'dpf', 'clutch-plate']) assert.ok(priceIn(g, type) > 0, `${g.id} lacks ${type}`);
  }
  for (const g of data.groups.filter((x) => x.fuel === 'petrol')) {
    assert.equal(priceIn(g, 'glow-plug'), undefined, g.id);
    assert.equal(priceIn(g, 'turbocharger') !== undefined, g.turbo, `${g.id}: a turbocharger only on turbo petrols`);
  }
  for (const g of data.groups.filter((x) => x.fuel === 'hybrid')) {
    assert.equal(priceIn(g, 'clutch-plate'), undefined, g.id);
    assert.ok(priceIn(g, 'engine-oil') > 0 && priceIn(g, 'battery-12v-aux') > 0, g.id);
  }
});

test('No duplicate part rows and no duplicate groups: shared prices use one id', () => {
  const rows = data.parts.map((p) => `${p.type}|${p.spec}|${p.price}`);
  assert.equal(new Set(rows).size, rows.length, 'a (type, spec, price) appears twice');
  assert.equal(PARTS.size, data.parts.length, 'part ids are unique');
  const lists = data.groups.map((g) => g.parts.join(' '));
  assert.equal(new Set(lists).size, lists.length, 'two groups have the same parts');
  assert.equal(GROUPS.size, data.groups.length, 'group ids are unique');
  // Sharing has to save a lot: far fewer rows than car-part prices.
  const s = parts.stats();
  assert.ok(s.carPartPrices > 10 * s.parts, `${s.carPartPrices} car-part prices in ${s.parts} rows`);
  for (const p of data.parts) assert.ok(data.groups.some((g) => g.parts.includes(p.id)), `${p.id} is used`);
});

test('Years are whole, within 1980 to 2026, and generations overlap by at most the changeover year', () => {
  for (const car of data.cars) {
    let lastEnd = 0;
    for (const { years: [from, to] } of car.generations) {
      assert.ok(Number.isInteger(from) && Number.isInteger(to), car.id);
      assert.ok(from >= 1980 && to <= 2026 && from <= to, `${car.id} ${from}-${to}`);
      assert.ok(from >= lastEnd, `${car.id}: ${from} starts before the last generation ended (${lastEnd})`);
      lastEnd = to;
    }
    assert.ok(lastEnd >= 2006, `${car.id} was not on sale from 2006`);
  }
});

test('Cars have a make, a catalogue segment, and unique lower-case aliases', () => {
  const seen = new Map();
  for (const car of data.cars) {
    assert.ok(car.make && car.name, car.id);
    assert.ok(Object.keys(catalogue.segments).includes(car.segment), car.id);
    const names = [...car.aliases, ...Object.keys(car.fuelAliases || {})];
    for (const a of names) {
      assert.match(a, /^[a-z0-9 +]+$/, `${car.id}: "${a}"`);
      assert.ok(!seen.has(a) || seen.get(a) === car.id, `"${a}" names ${seen.get(a)} and ${car.id}`);
      seen.set(a, car.id);
    }
    for (const fuel of Object.values(car.fuelAliases || {})) assert.ok(FUELS.includes(fuel), car.id);
  }
  const s = parts.stats();
  assert.ok(s.cars >= 250 && s.cars <= 350, `${s.cars} model lines`);
});

test('Prices are positive whole rupees', () => {
  for (const p of data.parts) assert.ok(Number.isSafeInteger(p.price) && p.price > 0, `${p.id}: ${p.price}`);
});

test('A bigger car never costs less, and a dearer brand never costs less, for the same part', () => {
  const groupsBy = (fixed) => {
    const out = new Map();
    for (const g of data.groups) {
      const k = fixed.map((f) => g[f]).join('|');
      if (!out.has(k)) out.set(k, []);
      out.get(k).push(g);
    }
    return [...out.values()];
  };
  const check = (sets, order, field) => {
    let pairs = 0;
    for (const set of sets) {
      set.sort((a, b) => order.indexOf(a[field]) - order.indexOf(b[field]));
      for (let i = 1; i < set.length; i++) {
        const [small, big] = [set[i - 1], set[i]];
        for (const t of data.partTypes) {
          const a = priceIn(small, t.id);
          const b = priceIn(big, t.id);
          if (a === undefined || b === undefined) continue;
          pairs += 1;
          assert.ok(a <= b, `${t.id}: ${small.label} ${a} > ${big.label} ${b}`);
        }
      }
    }
    return pairs;
  };
  assert.ok(check(groupsBy(['tier', 'fuel', 'turbo', 'scarce']), SIZES, 'size') > 1000, 'enough size pairs compared');
  assert.ok(check(groupsBy(['size', 'fuel', 'turbo', 'scarce']), TIERS, 'tier') > 1000, 'enough tier pairs compared');
});

test('A compact value-brand petrol car lands inside the sanity anchors', () => {
  const g = data.groups.find((x) => x.size === 'compact' && x.tier === 'value' && x.fuel === 'petrol' && !x.turbo && !x.scarce);
  const within = (type, low, high) => {
    const price = priceIn(g, type);
    assert.ok(price >= low && price <= high, `${type}: ${price} not in ${low}-${high}`);
  };
  within('brake-pad-front', 900, 1500);
  within('brake-disc-front', 1500, 2500);
  assert.ok(priceIn(g, 'clutch-plate') + priceIn(g, 'pressure-plate') >= 3500 && priceIn(g, 'clutch-plate') + priceIn(g, 'pressure-plate') <= 6000);
  within('air-filter', 250, 700);
  within('oil-filter', 120, 450);
  within('engine-oil', 1200, 3500);
  within('spark-plug', 150, 700);
  within('shock-front', 1800, 4500);
  within('ac-compressor', 12000, 28000);
  within('alternator', 6000, 15000);
  within('windshield', 4000, 12000);
  within('bumper-front', 2500, 9000);
  within('headlamp-unit', 2500, 18000);
  within('tyre', 4300, 5300);
});

test('findCar: id, name or alias, any case; null when unknown', () => {
  assert.equal(parts.findCar('maruti-swift').name, 'Maruti Swift');
  assert.equal(parts.findCar('MARUTI SWIFT').id, 'maruti-swift');
  assert.equal(parts.findCar('swift').id, 'maruti-swift');
  assert.equal(parts.findCar('S-Presso').id, 'maruti-s-presso');
  assert.equal(parts.findCar('wagon r').id, 'maruti-wagonr');
  assert.equal(parts.findCar('innova crysta').id, 'toyota-innova');
  assert.equal(parts.findCar('Nexon EV').id, 'tata-nexon');
  assert.equal(parts.findCar('Citroen C3').id, 'citroen-c3');
  assert.equal(parts.findCar('xuv700').id, 'mahindra-xuv700');
  assert.equal(parts.findCar('xuv').id, 'mahindra-xuv');
  assert.equal(parts.findCar('Tesla Roadster'), null);
  assert.equal(parts.findCar(''), null);
  assert.equal(parts.findCar(undefined), null);
});

test('generationFor: the generation on sale that year, the newer one in a changeover year', () => {
  assert.deepEqual(parts.generationFor('maruti-swift', 2015).years, [2011, 2018]);
  assert.deepEqual(parts.generationFor('maruti-swift', 2018).years, [2018, 2024]);
  assert.deepEqual(parts.generationFor('honda-city', 2008).years, [2008, 2014]);
  assert.equal(parts.generationFor('maruti-swift', 2001), null);
  assert.equal(parts.generationFor('maruti-swift', 2019.5), null);
  assert.equal(parts.generationFor('no-such-car', 2019), null);
});

test('partsFor returns exactly the group the file gives that car, year and fuel', () => {
  const swift = data.cars.find((c) => c.id === 'maruti-swift').generations.find((g) => g.years[0] === 2018);
  const r = parts.partsFor({ carId: 'maruti-swift', year: 2019, fuel: 'petrol' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.car, { id: 'maruti-swift', name: 'Maruti Swift' });
  assert.equal(r.group, swift.fits.petrol);
  assert.deepEqual(r.parts.map((p) => p.id), GROUPS.get(swift.fits.petrol).parts);
  const pads = r.parts.find((p) => p.type === 'brake-pad-front');
  assert.deepEqual(Object.keys(pads), ['id', 'type', 'name', 'category', 'unit', 'spec', 'price']);
  assert.equal(pads.price, PARTS.get(pads.id).price);

  // Several fuels and none asked: petrol, and it says so. One fuel: that one.
  assert.equal(r.fuelAssumed, false);
  const guess = parts.partsFor({ carId: 'swift', year: 2019 });
  assert.equal(guess.fuel, 'petrol');
  assert.equal(guess.fuelAssumed, true);
  const bolero = parts.partsFor({ carId: 'bolero', year: 2015 });
  assert.equal(bolero.fuel, 'diesel');
  assert.equal(bolero.fuelAssumed, false);
  const harrier = parts.partsFor({ carId: 'harrier', year: 2025 });
  assert.equal(harrier.fuel, 'diesel', 'no petrol: the first fuel it was sold with');
  assert.equal(harrier.fuelAssumed, true);
  // A name that says the fuel.
  assert.equal(parts.partsFor({ carId: 'nexon ev', year: 2022 }).fuel, 'electric');
  assert.equal(parts.partsFor({ carId: 'Swift diesel', year: 2015 }).fuel, 'diesel');
  // Changeover year: the generation that had the fuel asked for.
  const brezza = parts.partsFor({ carId: 'maruti-brezza', year: 2022, fuel: 'diesel' });
  assert.deepEqual(brezza.generation, [2016, 2022]);
});

test('partsFor and priceOf: not found for an unknown car, year, fuel or part', () => {
  const nf = (what) => ({ ok: false, error: 'not_found', what });
  assert.deepEqual(parts.partsFor({ carId: 'flying car', year: 2020 }), nf('car'));
  assert.deepEqual(parts.partsFor({ carId: 'maruti-swift', year: 2004 }), nf('year'));
  assert.deepEqual(parts.partsFor({ carId: 'maruti-swift', year: '2019' }), nf('year'));
  assert.deepEqual(parts.partsFor({ carId: 'maruti-swift', year: 2025, fuel: 'diesel' }), nf('fuel'));
  assert.deepEqual(parts.partsFor({ carId: 'maruti-swift', year: 2019, fuel: 'steam' }), nf('fuel'));
  assert.deepEqual(parts.priceOf({ carId: 'maruti-swift', year: 2019, fuel: 'petrol', type: 'glow-plug' }), nf('part'));
  assert.deepEqual(parts.priceOf({ carId: 'maruti-swift', year: 2019, fuel: 'petrol', type: 'flux-capacitor' }), nf('part'));
  assert.deepEqual(parts.priceOf({ carId: 'tata-nexon', year: 2022, fuel: 'electric', type: 'clutch-plate' }), nf('part'));
  assert.deepEqual(parts.partsForJob({ carId: 'maruti-swift', year: 2019, jobCode: 'TELEPORT' }), nf('job'));
  assert.deepEqual(parts.partsForJob({ carId: 'nobody', year: 2019, jobCode: 'GEN-SVC' }), nf('car'));
});

test('priceOf: real examples match the file', () => {
  const check = (q, expect) => {
    const r = parts.priceOf(q);
    assert.equal(r.ok, true, JSON.stringify(q));
    const car = data.cars.find((c) => c.id === q.carId);
    const gen = [...car.generations].reverse().find((g) => q.year >= g.years[0] && q.year <= g.years[1] && g.fits[q.fuel]);
    assert.equal(r.group, gen.fits[q.fuel], JSON.stringify(q));
    assert.ok(GROUPS.get(r.group).parts.includes(r.part.id), JSON.stringify(q));
    assert.equal(r.part.price, PARTS.get(r.part.id).price);
    for (const [k, v] of Object.entries(expect)) assert.equal(r[k] ?? r.part[k], v, `${JSON.stringify(q)} ${k}`);
    return r.part;
  };
  check({ carId: 'maruti-swift', year: 2019, fuel: 'petrol', type: 'brake-pad-front' }, { spec: 'compact car', fuel: 'petrol' });
  check({ carId: 'hyundai-creta', year: 2015, fuel: 'diesel', type: 'clutch-plate' }, { spec: 'mid-size car' });
  check({ carId: 'tata-nexon', year: 2022, fuel: 'electric', type: 'battery-12v-aux' }, { category: 'ev-hybrid' });
  check({ carId: 'honda-city', year: 2008, fuel: 'petrol', type: 'Front shock absorber (strut)' }, { type: 'shock-front' });
  check({ carId: 'hindustan-ambassador', year: 2007, fuel: 'diesel', type: 'bumper-front' }, {});
  const lux = check({ carId: 'land-rover-range-rover', year: 2023, fuel: 'diesel', type: 'tyre' }, {});
  const hatch = check({ carId: 'maruti-swift', year: 2023, fuel: 'petrol', type: 'tyre' }, { spec: '185/65 R15' });
  assert.ok(lux.price >= 3 * hatch.price, 'a luxury SUV tyre costs several times a hatchback tyre');
  // Diesel clutch costs more than petrol on the same car.
  const petrol = parts.priceOf({ carId: 'hyundai-creta', year: 2019, fuel: 'petrol', type: 'clutch-plate' }).part.price;
  const diesel = parts.priceOf({ carId: 'hyundai-creta', year: 2019, fuel: 'diesel', type: 'clutch-plate' }).part.price;
  assert.ok(diesel > petrol);
});

test('partsForJob: the routine parts add up to the total; the rest are listed as may-need', () => {
  const r = parts.partsForJob({ carId: 'maruti-swift', year: 2019, fuel: 'petrol', jobCode: 'gen-svc' });
  assert.equal(r.ok, true);
  assert.equal(r.jobCode, 'GEN-SVC');
  assert.deepEqual(r.parts.map((p) => p.type), ['engine-oil', 'oil-filter', 'air-filter', 'cabin-filter', 'drain-plug-washer']);
  assert.equal(r.total, r.parts.reduce((s, p) => s + p.price, 0));
  assert.ok(r.mayNeed.some((p) => p.type === 'spark-plug'));
  // The job's part totals sit near the catalogue's parts range for a hatchback.
  for (const code of ['GEN-SVC', 'BRK-SVC', 'CLUTCH', 'AC-SVC', 'BAT-REPL', 'TYRE-REPL']) {
    const job = catalogue.jobs.find((j) => j.code === code);
    const { total } = parts.partsForJob({ carId: 'maruti-swift', year: 2019, fuel: 'petrol', jobCode: code });
    assert.ok(total >= job.parts[0] * 0.8 && total <= job.parts[1] * 1.2, `${code}: ${total} vs ${job.parts}`);
  }
  // An electric car's service has no engine oil; an inspection job has nothing routine.
  const ev = parts.partsForJob({ carId: 'tata-nexon', year: 2022, fuel: 'electric', jobCode: 'GEN-SVC' });
  assert.ok(!ev.parts.some((p) => p.type === 'engine-oil'));
  const diag = parts.partsForJob({ carId: 'maruti-swift', year: 2019, fuel: 'petrol', jobCode: 'ENG-DIAG' });
  assert.equal(diag.total, 0);
  assert.ok(diag.mayNeed.length > 5);
});

test('stats counts what is in the file', () => {
  const s = parts.stats();
  assert.equal(s.cars, data.cars.length);
  assert.equal(s.partTypes, data.partTypes.length);
  assert.equal(s.parts, data.parts.length);
  assert.equal(s.groups, data.groups.length);
  assert.equal(s.generations, data.cars.reduce((n, c) => n + c.generations.length, 0));
  assert.equal(s.fits, data.cars.reduce((n, c) => n + c.generations.reduce((m, g) => m + Object.keys(g.fits).length, 0), 0));
  assert.ok(s.makes >= 30, `${s.makes} makes`);
});
