'use strict';

/**
 * The price database: jobs, garages and how an estimate is worked out.
 *
 * Every number the caller hears comes from here, never from the AI. The AI
 * only picks which job code fits the symptoms.
 *
 *   estimate = job price range  x  car size  x  garage price level
 */

const catalogue = require('./data/catalogue.json');
const config = require('./config');
const { slotText } = require('./phrases');

const JOBS = new Map(catalogue.jobs.map((j) => [j.code, j]));
const JOB_CODES = catalogue.jobs.map((j) => j.code);
// Every car we know. The catalogue keeps newer models in "moreCars" because
// server/speech.js turns each entry in "cars" into a speech-recognition hint
// and keeps only 50 terms: more "cars" would push out every area hint.
const CARS = [...catalogue.cars, ...(catalogue.moreCars || [])];
const SLOT_STARTS = [9, 11, 13, 15, 17]; // two-hour visit windows, 9 am to 7 pm
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const SCRIPTS = {
  hi: /[ऀ-ॿ]/,
  kn: /[ಀ-೿]/,
  ta: /[஀-௿]/,
  te: /[ఀ-౿]/,
};

/** Round to a number that is easy to say: 450, 2,600, 22,000. */
const round50 = (n) => {
  const step = n < 1000 ? 50 : n < 10000 ? 100 : 500;
  return Math.round(n / step) * step;
};
const getJob = (code) => JOBS.get(code) || null;
const localName = (names, lang) => (names && (names[lang] || names.en)) || '';

/* ---------- names, as they should be spoken in each language ---------- */

const jobName = (code, lang) => localName(getJob(code)?.name, lang);
const jobCauses = (code, lang) => localName(getJob(code)?.causes, lang);

/** A known name in the caller's script ("ಕ್ರೆಟಾ"), else the English name. */
function nameInScript(entry, englishName, lang) {
  const script = SCRIPTS[lang];
  if (!script || !entry) return englishName;
  return (entry.aliases || []).find((alias) => script.test(alias)) || englishName;
}

function spokenCar(car, lang) {
  if (!car) return '';
  const entry = CARS.find((c) => c.name === car.name);
  return nameInScript(entry, car.name, lang);
}

function spokenArea(area, lang) {
  if (!area) return '';
  const entry = catalogue.areas.find((a) => a.name === area.name);
  return nameInScript(entry, area.name, lang);
}

/* ---------- estimates ---------- */

function segmentFactor(segment) {
  return catalogue.segments[segment] || catalogue.segments[catalogue.defaultSegment];
}

/** The usual price range for a job on this size of car. */
const CITIES = new Map((catalogue.cities || []).map((c) => [c.id, c]));
const cityFactor = (city) => CITIES.get(city)?.priceFactor || 1;

/** A city's name in the caller's language ("சென்னை"), else English. */
function cityName(city, lang = 'en') {
  const c = CITIES.get(city);
  return c ? c.name[lang] || c.name.en : '';
}

/**
 * The catalogue cities we book visits in (CARFIX_SERVICE_CITIES, read on every
 * call so tests can change it). Unknown ids are ignored; none left means the first city.
 */
function servedCities() {
  const list = (config.serviceCities || []).filter((id) => CITIES.has(id));
  return list.length ? [...new Set(list)] : [catalogue.cities[0].id];
}
const isServed = (city) => servedCities().includes(city);

/** Price range for one or more jobs done in the same visit (ranges add up). */
function jobsRange(codes) {
  const list = (Array.isArray(codes) ? codes : [codes]).map(getJob);
  return [list.reduce((sum, j) => sum + j.range[0], 0), list.reduce((sum, j) => sum + j.range[1], 0)];
}

function estimateRange(codes, segment, city) {
  const range = jobsRange(codes);
  const f = segmentFactor(segment) * cityFactor(city);
  return { low: round50(range[0] * f), high: round50(range[1] * f) };
}

/**
 * Why a fixed job costs what it does: its parts and labour ranges from the
 * catalogue, scaled exactly as the quoted range is (car size x city).
 * Null for a job that needs a check first (it has no parts and labour yet).
 */
function partsAndLabour(code, segment, city) {
  const job = getJob(code);
  if (!job || job.kind !== 'fixed' || !job.parts || !job.labour) return null;
  const f = segmentFactor(segment) * cityFactor(city);
  const scale = ([low, high]) => [round50(low * f), round50(high * f)];
  return { parts: scale(job.parts), labour: scale(job.labour) };
}

/* ---------- appointment slots (Bangalore time) ---------- */

/** Hours since midnight today, in India Standard Time. */
function istClock(now) {
  const d = new Date(now.getTime() + IST_OFFSET_MS);
  return d.getUTCHours() + d.getUTCMinutes() / 60;
}

/**
 * A visit window the caller asked for: a day (0 today, 1 tomorrow, 2 day
 * after), a part of the day, and/or simply later than the window offered.
 * Never earlier than the garage can make. Null when nothing fits by day after tomorrow.
 */
function slotFor(now, leadHours, { day = null, part = null, after = null } = {}) {
  const ready = istClock(now) + leadHours;
  const PARTS = { morning: [9, 11], afternoon: [13, 15], evening: [17] };
  for (let d = 0; d <= 2; d++) {
    if (day !== null && d !== day) continue;
    for (const start of SLOT_STARTS) {
      const at = d * 24 + start;
      if (at < ready) continue;
      if (part && !PARTS[part].includes(start)) continue;
      if (after && at <= after.dayOffset * 24 + after.startHour) continue;
      return { dayOffset: d, startHour: start, waitHours: at - istClock(now) };
    }
  }
  return null;
}

/** The first two-hour window a garage can make, given how much notice it needs. */
function earliestSlot(now, leadHours) {
  const ready = istClock(now) + leadHours;
  for (let day = 0; day < 4; day++) {
    for (const start of SLOT_STARTS) {
      if (day * 24 + start >= ready) return { dayOffset: day, startHour: start, waitHours: day * 24 + start - istClock(now) };
    }
  }
  return { dayOffset: 2, startHour: SLOT_STARTS[0], waitHours: 48 };
}

/* ---------- three quotes ---------- */

/** Garages in the caller's city; within a city, those that cover the area first. */
function garagesFor(city, zone) {
  const inCity = catalogue.garages.filter((g) => g.city === city);
  const byRating = (inCity.length ? inCity : catalogue.garages).sort((a, b) => b.rating - a.rating);
  const local = zone ? byRating.filter((g) => !g.zones.length || g.zones.includes(zone)) : [...byRating];
  // Fewer than three garages cover this area: add the best-rated ones in the city.
  for (const g of byRating) if (local.length < 3 && !local.includes(g)) local.push(g);
  return local;
}

/**
 * Three garages for one job. The lowest price, the best rated and the
 * earliest visit are always among them. Each garage carries every label that
 * is true for it (one garage can be both the cheapest and the earliest), and
 * the list is ordered by price. One garage is suggested.
 */
function buildQuote({ code, codes, segment, zone, city, lang, now = new Date() }) {
  const all = codes && codes.length ? codes : [code];
  const jobs = all.map(getJob);
  // Several problems are fixed in one visit: an inspection if any job needs
  // one, at the workshop if any job needs it.
  const job = {
    kind: jobs.some((j) => j.kind === 'inspect') ? 'inspect' : 'fixed',
    where: jobs.some((j) => j.where === 'workshop') ? 'workshop' : 'doorstep',
    range: jobsRange(all),
  };
  code = all[0];
  const range = estimateRange(all, segment, city);
  const f = segmentFactor(segment) * cityFactor(city);

  const candidates = garagesFor(city, zone).map((g) => {
    const low = round50(job.range[0] * f * g.priceFactor);
    const high = round50(job.range[1] * f * g.priceFactor);
    const slot = earliestSlot(now, g.leadHours);
    return { garage: g, low, high, price: round50((low + high) / 2), slot };
  });

  const best = (compare) => [...candidates].sort(compare)[0];
  const cheapest = best((a, b) => a.price - b.price || b.garage.rating - a.garage.rating);
  const bestRated = best((a, b) => b.garage.rating - a.garage.rating || a.price - b.price);
  const earliest = best((a, b) => a.slot.waitHours - b.slot.waitHours || a.price - b.price);

  const minPrice = cheapest.price;
  const score = (p) => p.garage.rating - (p.price / minPrice - 1) * 1.5 - (p.slot.waitHours / 24) * 0.4;

  const picked = [...new Set([cheapest, bestRated, earliest])];
  for (const c of [...candidates].sort((a, b) => score(b) - score(a))) {
    if (picked.length >= 3) break;
    if (!picked.includes(c)) picked.push(c);
  }
  picked.sort((a, b) => a.price - b.price || b.garage.rating - a.garage.rating);

  // Labels are worked out after picking, so every label is true.
  const tagsFor = (p) =>
    [
      p.price === cheapest.price && 'cheapest',
      p.garage.rating === bestRated.garage.rating && 'best_rated',
      p.slot.waitHours <= earliest.slot.waitHours + 0.01 && 'earliest',
    ].filter(Boolean);

  const suggested = picked.reduce((top, p) => (score(p) > score(top) ? p : top), picked[0]);

  const options = picked.map((p, i) => ({
    n: i + 1,
    tags: tagsFor(p),
    garageId: p.garage.id,
    garage: localName(p.garage.name, lang),
    garageEn: p.garage.name.en,
    rating: p.garage.rating,
    reviews: p.garage.reviews,
    low: p.low,
    high: p.high,
    price: p.price,
    slot: { dayOffset: p.slot.dayOffset, startHour: p.slot.startHour },
    slotText: slotText(lang, p.slot.dayOffset, p.slot.startHour),
    slotTextEn: slotText('en', p.slot.dayOffset, p.slot.startHour),
    suggested: p === suggested,
  }));

  return {
    code,
    codes: all,
    kind: job.kind,
    where: job.where,
    low: range.low,
    high: range.high,
    fee: job.kind === 'inspect' ? catalogue.inspectionFee : 0,
    options,
    suggestedN: options.find((o) => o.suggested).n,
  };
}

/** The option a caller means by "cheapest", "earliest", "the second one"... */
function optionFor(quote, choice) {
  if (!choice) return null;
  if (choice === 'suggested') return quote.options[quote.suggestedN - 1];
  const ordinal = /^option_(\d)$/.exec(choice);
  if (ordinal) return quote.options[Number(ordinal[1]) - 1] || null;
  return quote.options.find((o) => o.tags.includes(choice)) || null;
}

/** Re-label an existing quote for another language (the caller switched). */
function relabelQuote(quote, lang) {
  return {
    ...quote,
    options: quote.options.map((o) => {
      const g = catalogue.garages.find((x) => x.id === o.garageId);
      return { ...o, garage: localName(g.name, lang), slotText: slotText(lang, o.slot.dayOffset, o.slot.startHour) };
    }),
  };
}

/** A starting point for the mechanic's final quote: parts and labour. */
function draftFinalItems(quote, option) {
  const items = [];
  if (quote.kind === 'inspect') items.push({ label: 'Inspection visit', amount: quote.fee });
  const parts = round50(option.price * 0.6);
  items.push({ label: 'Parts', amount: parts });
  items.push({ label: 'Labour', amount: option.price - parts });
  return items;
}

/* ---------- one quotation from the price table (V2) ---------- */

/** "Maruti Swift" -> "maruti-swift": how a car's id is made from its name. */
const carIdOf = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const CARS_BY_ID = new Map(CARS.map((c) => [c.id, c]));

/** A car in the price table by its id ("maruti-swift") or its name ("Maruti Swift"); null if it is not there. */
function findCar(idOrName) {
  const key = String(idOrName || '').trim();
  if (!key) return null;
  return CARS_BY_ID.get(key) || CARS_BY_ID.get(carIdOf(key)) || null;
}

/** The year it is now in India, which a car's age is counted from. */
const istYear = (now) => new Date(now.getTime() + IST_OFFSET_MS).getUTCFullYear();

/**
 * The newest model year anyone can have: next year, in India time, because
 * next year's models go on sale before the year ends. The one bound for
 * hearing a year (rules.detectYear) and quoting for it (quote, which also
 * keeps to the car's own `years`).
 */
const latestModelYear = (now = new Date()) => istYear(now) + 1;

/** Older cars cost more to work on: the factor for a car this many years old. */
function ageFactor(age) {
  const bands = catalogue.ageBands;
  return (bands.find((b) => age <= b.upTo) || bands[bands.length - 1]).factor;
}

const midpoint = ([low, high]) => (low + high) / 2;
const notFound = (what) => ({ ok: false, error: 'not_found', what });

/**
 * The one quotation the caller hears, in paise (rupees x 100), worked out
 * only from the price table:
 *
 *   amount = table amount  x  car size  x  city price level  x  car age
 *
 * A fixed job is priced at the middle of its parts range plus the middle of
 * its labour range, each rounded to a number that is easy to say. An
 * inspection job has no price until a mechanic looks, only a range. Anything
 * not in the table (car, model year, job or city) comes back as not_found, so
 * the call goes to a person instead of hearing a guess.
 */
function quote({ carId, year, jobCodes, visitFeePaise, now = new Date(), city = 'bengaluru' } = {}) {
  const car = findCar(carId);
  if (!car) return notFound('car');
  const thisYear = istYear(now);
  if (!Number.isInteger(year) || year < car.years[0] || year > car.years[1] || year > latestModelYear(now)) return notFound('year');
  const codes = Array.isArray(jobCodes) ? [...new Set(jobCodes)] : [];
  if (!codes.length || !codes.every((code) => JOBS.has(code))) return notFound('job');
  if (!CITIES.has(city)) return notFound('city');
  if (visitFeePaise !== undefined && visitFeePaise !== null && !(Number.isSafeInteger(visitFeePaise) && visitFeePaise >= 0)) {
    throw new TypeError('visitFeePaise must be a whole number of paise, 0 or more');
  }

  // A next-year model is a new car: age 0.
  const factor = segmentFactor(car.segment) * cityFactor(city) * ageFactor(Math.max(0, thisYear - year));
  const paise = (rupees) => round50(rupees * factor) * 100;
  const lines = codes.map((code) => {
    const job = JOBS.get(code);
    const range = { lowPaise: paise(job.range[0]), highPaise: paise(job.range[1]) };
    if (job.kind !== 'fixed') return { code, kind: 'inspect', partsPaise: null, labourPaise: null, pricePaise: null, ...range };
    const partsPaise = paise(midpoint(job.parts));
    const labourPaise = paise(midpoint(job.labour));
    return { code, kind: 'fixed', partsPaise, labourPaise, pricePaise: partsPaise + labourPaise, ...range };
  });
  const fixed = lines.filter((l) => l.kind === 'fixed');

  return {
    ok: true,
    car: { id: car.id, name: car.name, segment: car.segment },
    year,
    lines,
    visitFeePaise: visitFeePaise ?? catalogue.inspectionFee * 100,
    totalPaise: fixed.length ? fixed.reduce((sum, l) => sum + l.pricePaise, 0) : null,
    hasInspect: lines.some((l) => l.kind === 'inspect'),
  };
}

module.exports = {
  catalogue,
  CARS,
  JOB_CODES,
  getJob,
  jobName,
  jobCauses,
  spokenCar,
  spokenArea,
  estimateRange,
  partsAndLabour,
  cityName,
  servedCities,
  isServed,
  earliestSlot,
  slotFor,
  buildQuote,
  optionFor,
  relabelQuote,
  draftFinalItems,
  findCar,
  quote,
  latestModelYear,
};
