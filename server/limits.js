'use strict';

/**
 * A small in-memory rate limiter, so a public demo link cannot be used to
 * burn through the AI credits. Each visitor (by IP address) gets a bucket of
 * requests per group that refills over time.
 */

const GROUPS = {
  start: { capacity: 12, perMinute: 2 }, // new calls
  turn: { capacity: 120, perMinute: 30 }, // things said on a call
  audio: { capacity: 120, perMinute: 30 }, // speech to text and text to speech
  desk: { capacity: 240, perMinute: 120 }, // service desk refreshes
};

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
