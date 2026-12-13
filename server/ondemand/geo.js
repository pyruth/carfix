'use strict';

/**
 * Distances and arrival times for dispatch (contracts/ondemand.md section 4).
 *
 *   km(a, b)                 straight-line km between two { lat, lng } points
 *   etaMin(km)               km x 1.4 road factor / 20 km/h, rounded up to minutes
 *   stepToward(from, to, km) a point `km` closer to `to` (or `to` itself when that is nearer)
 */

const EARTH_KM = 6371;
const ROAD_FACTOR = 1.4;
const ROAD_KMH = 20;
// Straight-line km covered per hour, so a partner moving at this speed arrives on etaMin.
const STRAIGHT_KMH = ROAD_KMH / ROAD_FACTOR;

const rad = (d) => (d * Math.PI) / 180;

function km(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Whole minutes; the tiny epsilon keeps 2.0000000001 from becoming 3. */
function etaMin(distanceKm) {
  const min = ((Math.max(0, distanceKm) * ROAD_FACTOR) / ROAD_KMH) * 60;
  return Math.max(0, Math.ceil(min - 1e-9));
}

/** Short hops inside a city, so a straight line in lat/lng is close enough. */
function stepToward(from, to, stepKm) {
  const d = km(from, to);
  if (d <= stepKm || d === 0) return { lat: to.lat, lng: to.lng };
  const f = stepKm / d;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}

module.exports = { km, etaMin, stepToward, STRAIGHT_KMH, ROAD_FACTOR, ROAD_KMH };
