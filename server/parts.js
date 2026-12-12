'use strict';

/**
 * Part-level price list: what each part costs for one car, model year and fuel.
 *
 * ESTIMATED PRICES ONLY. Every price comes from server/data/parts.json, which
 * scripts/build-parts.js works out by rule (base price x car size x brand tier
 * x fuel, rounded). They are sample figures for a prototype, not real market,
 * dealer or manufacturer prices, and part ids such as BPF-014 are CarFix's own
 * internal ids, not maker part numbers.
 *
 * The file is loaded once, when this module is first required; every function
 * below is pure and does no I/O.
 *
 *   findCar('Swift')                                        -> car entry or null
 *   partsFor({ carId: 'maruti-swift', year: 2019 })         -> every part and price
 *   priceOf({ carId, year, fuel, type: 'brake-pad-front' }) -> one part
 *   partsForJob({ carId, year, fuel, jobCode: 'BRK-SVC' })  -> the parts a job uses, with a total
 */

const data = require('./data/parts.json');

const FUELS = ['petrol', 'diesel', 'cng', 'hybrid', 'electric'];
// Words a caller or another module may use for a fuel.
const FUEL_WORDS = { petrol: 'petrol', gasoline: 'petrol', diesel: 'diesel', cng: 'cng', hybrid: 'hybrid', electric: 'electric', ev: 'electric' };

/** "Maruti S-Presso", "maruti-s-presso" and " MARUTI  s presso" all become "maruti s presso". */
const key = (text) => String(text ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9+]+/g, ' ').trim();

const TYPES = new Map(data.partTypes.map((t) => [t.id, t]));
const TYPE_NAMES = new Map(data.partTypes.map((t) => [key(t.name), t]));
const PARTS = new Map(data.parts.map((p) => [p.id, p]));
const GROUPS = new Map(data.groups.map((g) => [g.id, g]));
const JOBS = new Set(data.jobCodes);

// Every way to name a car: id, name, aliases, and names that also say the fuel ("nexon ev").
const NAMES = new Map();
for (const car of data.cars) {
  for (const name of [car.id, car.name, ...car.aliases]) NAMES.set(key(name), { car, fuel: null });
  for (const [name, fuel] of Object.entries(car.fuelAliases || {})) NAMES.set(key(name), { car, fuel });
}

const notFound = (what) => ({ ok: false, error: 'not_found', what });
const fuelOf = (word) => (word === undefined || word === null || word === '' ? null : FUEL_WORDS[key(word)] || undefined);

/** A car and the fuel its name implies: "Nexon EV" is the Nexon, electric. */
function resolve(idOrName) {
  const k = key(idOrName);
  if (!k) return null;
  if (NAMES.has(k)) return NAMES.get(k);
  // "Swift diesel", "Tiago CNG", "Creta EV": a known car followed by a fuel word.
  const m = /^(.*) (petrol|diesel|cng|hybrid|electric|ev)$/.exec(k);
  if (m && NAMES.has(m[1])) return { car: NAMES.get(m[1]).car, fuel: FUEL_WORDS[m[2]] };
  return null;
}

/** A car by its id ("maruti-swift"), name ("Maruti Swift") or alias ("swift"); case does not matter. Null if unknown. */
function findCar(idOrNameOrAlias) {
  return resolve(idOrNameOrAlias)?.car || null;
}

/** Generations on sale in this year, newest first (a changeover year has two). */
function generationsIn(car, year) {
  if (!car || !Number.isInteger(year)) return [];
  return car.generations.filter((g) => year >= g.years[0] && year <= g.years[1]).reverse();
}

/**
 * The generation of a car sold new in this year, or null. In a changeover year
 * the newer generation is returned.
 */
function generationFor(carId, year) {
  return generationsIn(findCar(carId), year)[0] || null;
}

const partView = (id) => {
  const p = PARTS.get(id);
  const t = TYPES.get(p.type);
  return { id: p.id, type: p.type, name: t.name, category: t.category, unit: t.unit, spec: p.spec, price: p.price };
};

/**
 * Every part and its estimated price for one car, year and fuel.
 * Fuel may be left out: a generation sold with one fuel uses it; otherwise
 * petrol is assumed (or the first fuel it was sold with) and fuelAssumed says so.
 * Unknown car, year or fuel comes back as { ok: false, error: 'not_found', what }.
 */
function partsFor({ carId, year, fuel } = {}) {
  const hit = resolve(carId);
  if (!hit) return notFound('car');
  const { car } = hit;
  const gens = generationsIn(car, year);
  if (!gens.length) return notFound('year');

  const asked = fuelOf(fuel);
  if (asked === undefined) return notFound('fuel');
  const wanted = asked || hit.fuel;
  let gen;
  let used;
  let fuelAssumed = false;
  if (wanted) {
    gen = gens.find((g) => g.fits[wanted]);
    if (!gen) return notFound('fuel');
    used = wanted;
  } else {
    gen = gens[0];
    const sold = FUELS.filter((f) => gen.fits[f]);
    used = sold.length === 1 ? sold[0] : gen.fits.petrol ? 'petrol' : sold[0];
    fuelAssumed = sold.length > 1;
  }
  const group = GROUPS.get(gen.fits[used]);
  return {
    ok: true,
    car: { id: car.id, name: car.name },
    year,
    fuel: used,
    fuelAssumed,
    generation: gen.years,
    group: group.id,
    parts: group.parts.map(partView),
  };
}

/** One part type ("brake-pad-front" or "Front brake pads") for one car, year and fuel. */
function priceOf({ carId, year, fuel, type } = {}) {
  const all = partsFor({ carId, year, fuel });
  if (!all.ok) return all;
  const t = TYPES.get(type) || TYPE_NAMES.get(key(type));
  const part = t && all.parts.find((p) => p.type === t.id);
  if (!part) return notFound('part');
  const { parts, ...rest } = all;
  return { ...rest, part };
}

/**
 * The parts one of the catalogue's job codes uses on this car.
 *   parts    what the job normally replaces; total adds these up (one of each, at the listed unit)
 *   mayNeed  parts the job sometimes needs, priced but not in the total
 * Inspection jobs (ENG-DIAG...) usually have only mayNeed and a total of 0.
 */
function partsForJob({ carId, year, fuel, jobCode } = {}) {
  const code = String(jobCode || '').toUpperCase();
  if (!JOBS.has(code)) return notFound('job');
  const all = partsFor({ carId, year, fuel });
  if (!all.ok) return all;
  const { parts, ...rest } = all;
  const routine = parts.filter((p) => TYPES.get(p.type).routine.includes(code));
  const mayNeed = parts.filter((p) => TYPES.get(p.type).jobs.includes(code) && !routine.includes(p));
  return { ...rest, jobCode: code, parts: routine, mayNeed, total: routine.reduce((sum, p) => sum + p.price, 0) };
}

/** Counts, including how many car-part prices the shared rows stand for. */
function stats() {
  let generations = 0;
  let fits = 0;
  let carPartPrices = 0;
  for (const car of data.cars) {
    generations += car.generations.length;
    for (const g of car.generations) {
      for (const id of Object.values(g.fits)) {
        fits += 1;
        carPartPrices += GROUPS.get(id).parts.length;
      }
    }
  }
  return {
    makes: new Set(data.cars.map((c) => c.make)).size,
    cars: data.cars.length,
    generations,
    fits,
    partTypes: data.partTypes.length,
    parts: data.parts.length,
    groups: data.groups.length,
    carPartPrices,
  };
}

module.exports = { data, FUELS, findCar, generationFor, partsFor, priceOf, partsForJob, stats };
