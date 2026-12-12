'use strict';

/**
 * A small in-memory rate limiter, so a public demo link cannot be used to
 * burn through the AI credits. Each visitor (by IP address) gets a bucket of
 * requests per group that refills over time.
 */

const config = require('./config');

// Per IP address. At an event, many phones share one Wi-Fi address, so
// RATE_LIMIT_SCALE (10 in EVENT_MODE) raises every limit together.
const BASE = {
  start: { capacity: 12, perMinute: 2 }, // new calls
  turn: { capacity: 120, perMinute: 30 }, // things said on a call
  audio: { capacity: 120, perMinute: 30 }, // speech to text and text to speech
  desk: { capacity: 240, perMinute: 120 }, // screen refreshes
  account: { capacity: 10, perMinute: 2 }, // sign-ups
  login: { capacity: 20, perMinute: 6 }, // staff sign-ins per IP: 11 staff (6 desk, 4 mechanics, the desk account) may share one office Wi-Fi
  loginEmail: { capacity: 8, perMinute: 4 }, // staff sign-ins per email (guessing one account's password)
};
const GROUPS = Object.fromEntries(
  Object.entries(BASE).map(([name, r]) => [name, { capacity: r.capacity * config.rateLimitScale, perMinute: r.perMinute * config.rateLimitScale }]),
);

const buckets = new Map();

function allow(ip, group, now = Date.now()) {
  const rule = GROUPS[group];
  if (!rule) return true;
  const key = `${group}|${ip}`;
  const bucket = buckets.get(key) || { tokens: rule.capacity, at: now };
  bucket.tokens = Math.min(rule.capacity, bucket.tokens + ((now - bucket.at) / 60000) * rule.perMinute);
  bucket.at = now;
  const ok = bucket.tokens >= 1;
  if (ok) bucket.tokens -= 1;
  buckets.set(key, bucket);
  return ok;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, b] of buckets) if (now - b.at > 30 * 60 * 1000) buckets.delete(key);
}, 5 * 60 * 1000).unref();

module.exports = { allow };
