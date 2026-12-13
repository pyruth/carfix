'use strict';

/**
 * Options for a job, from server/data/services.json only (contracts/ondemand.md
 * section 2, "Each service offers 1 to 3 options"). The voice agent and the
 * screens never invent a price: they read these.
 *
 *   options(job, { now }) -> { ok: true, options, details } | { ok: false, error, ... }
 *
 *   wash       3 options, the packages priced for the car's segment
 *   breakdown  1 option, the job; towing adds the km past the included 10, the
 *              night extra applies 22:00-06:00 in Bengaluru; payNowPaise is the visit fee
 *   battery    3 options, one per brand, for the car's spec (fitment, then the
 *              segment), minus the old-battery credit
 *
 * Refuses with not_allowed {reason: "out_of_area"} more than 25 km from the
 * centre of Bengaluru. details is what the quote learnt (battery spec, tow km,
 * night), merged into job.details by jobs.quote().
 */

const services = require('../data/services.json');

const CENTRE = { lat: 12.9716, lng: 77.5946 };
const MAX_KM = 25;
const ROAD_FACTOR = 1.4; // straight line to road km, as for the arrival time (section 4)
const IST_OFFSET_MIN = 330;

const toRad = (d) => (d * Math.PI) / 180;
/** Straight-line km between two { lat, lng }. */
function km(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(s));
}

const hasPoint = (p) => Boolean(p) && Number.isFinite(p.lat) && Number.isFinite(p.lng);
const outOfArea = (loc) => km(CENTRE, loc) > MAX_KM;

/** True between services.nightHours [22, 6] in Bengaluru time. */
function isNight(now = new Date()) {
  const [from, to] = services.nightHours;
  const minutes = (now.getUTCHours() * 60 + now.getUTCMinutes() + IST_OFFSET_MIN) % 1440;
  const hour = Math.floor(minutes / 60);
  return from > to ? hour >= from || hour < to : hour >= from && hour < to;
}

const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN')}`;

function washOptions(job) {
  const segment = job.car && job.car.segment;
  if (!segment || !services.services.wash.packages[0].price[segment]) return { ok: false, error: 'invalid', fields: ['car.segment'] };
  const options = services.services.wash.packages.map((pk) => ({
    id: pk.id,
    title: pk.name,
    lines: [{ name: pk.name, pricePaise: pk.price[segment] }],
    totalPaise: pk.price[segment],
    payNowPaise: pk.price[segment],
    minutes: pk.minutes,
    note: `About ${pk.minutes} minutes`,
  }));
  return { ok: true, options, details: {} };
}

/** Tow km: details.towKm, or from details.towTo {lat, lng} (straight line x 1.4), rounded up; null when unknown. */
function towKmOf(job) {
  const d = job.details || {};
  if (typeof d.towKm === 'number' && Number.isFinite(d.towKm) && d.towKm >= 0) return Math.ceil(d.towKm);
  if (hasPoint(d.towTo) && hasPoint(job.location)) return Math.ceil(km(job.location, d.towTo) * ROAD_FACTOR);
  return null;
}

function breakdownOptions(job, now) {
  const jobId = job.details && job.details.jobId;
  const j = services.services.breakdown.jobs.find((x) => x.id === jobId);
  if (!j) return { ok: false, error: 'invalid', fields: ['details.jobId'] };
  const fee = services.visitFeePaise;
  const night = isNight(now);
  const details = { night };
  const notes = [];
  let lines;
  let totalPaise;
  if (j.price == null) {
    lines = [{ name: 'Visit fee', pricePaise: fee }];
    totalPaise = null;
    notes.push('The mechanic tells you the repair price on the spot, before starting.');
  } else {
    lines = [{ name: j.name, pricePaise: j.price }];
    notes.push('Pay the visit fee now and the rest when the job is done.');
  }
  if (j.includedKm != null) {
    const towKm = towKmOf(job);
    details.towKm = towKm;
    lines[0].name = `${j.name} (first ${j.includedKm} km)`;
    if (towKm == null) notes.push(`Past ${j.includedKm} km it's ${rupees(j.perKmPaise)} a km, paid on the spot.`);
    else if (towKm > j.includedKm) lines.push({ name: `${towKm - j.includedKm} km past ${j.includedKm} km`, pricePaise: (towKm - j.includedKm) * j.perKmPaise });
  }
  if (j.plusFuel) notes.push('Plus the fuel at the pump price, paid to the mechanic.');
  if (night) lines.push({ name: 'Night visit (10 pm to 6 am)', pricePaise: services.nightExtraPaise });
  if (totalPaise !== null) totalPaise = lines.reduce((sum, l) => sum + l.pricePaise, 0);
  const option = { id: j.id, title: j.name, lines, totalPaise, payNowPaise: fee, minutes: j.minutes, note: notes.join(' ') };
  return { ok: true, options: [option], details };
}

/** The battery spec for a car: fitment by carId|fuel, then the segment; details.spec as a last resort. */
function batterySpec(job) {
  const b = services.services.battery;
  const car = job.car || {};
  const byFit = car.carId && car.fuel ? b.fitment[`${car.carId}|${car.fuel}`] : null;
  const spec = byFit || b.segmentSpec[car.segment] || (job.details && job.details.spec);
  return b.specs[spec] ? spec : null;
}

function batteryOptions(job) {
  const b = services.services.battery;
  const spec = batterySpec(job);
  if (!spec) return { ok: false, error: 'invalid', fields: ['car'] };
  const options = b.tiers.map((tier) => {
    const price = b.specs[spec][tier];
    const { brand, warrantyYears } = b.brands[tier];
    return {
      id: `bat-${spec}-${tier}`,
      title: `${brand} ${spec}, ${warrantyYears}-year warranty`,
      brand,
      warrantyYears,
      tier,
      lines: [
        { name: `${brand} ${spec} battery`, pricePaise: price },
        { name: 'Old battery credit', pricePaise: -b.oldBatteryCreditPaise },
      ],
      totalPaise: price - b.oldBatteryCreditPaise,
      payNowPaise: price - b.oldBatteryCreditPaise,
      minutes: b.minutes,
      note: 'Fitting included; we take the old battery',
    };
  });
  return { ok: true, options, details: { spec } };
}

function options(job, { now = new Date() } = {}) {
  if (!services.services[job.service]) return { ok: false, error: 'invalid', fields: ['service'] };
  // A typed address with no pin can be quoted; the area check needs a pin.
  const typedOnly = !hasPoint(job.location) && Boolean(job.location && job.location.address);
  if (!hasPoint(job.location) && !typedOnly) return { ok: false, error: 'invalid', fields: ['location'] };
  if (!typedOnly && outOfArea(job.location)) return { ok: false, error: 'not_allowed', reason: 'out_of_area', km: Math.round(km(CENTRE, job.location) * 10) / 10, allowedActions: [] };
  if (job.service === 'wash') return washOptions(job);
  if (job.service === 'breakdown') return breakdownOptions(job, now);
  return batteryOptions(job);
}

module.exports = { options, km, isNight, outOfArea, batterySpec, towKmOf, CENTRE, MAX_KM };
