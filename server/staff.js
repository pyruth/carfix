'use strict';

/**
 * Staff sign-in: the service desk and the mechanics.
 *
 * With Supabase (config.supabaseEnabled): email and password through Supabase
 * Auth. The token the page keeps is the Supabase access token; every staff
 * request is checked against Supabase (GET /auth/v1/user), and the answer is
 * kept for a minute. Who someone is comes from the `staff` table: role
 * 'desk' or 'mechanic' (with their mechanic_id), and `active`.
 *
 * Without Supabase (tests, a laptop): STAFF_PASSCODE, as before. The same
 * email form works too: the passcode is the password for the built-in emails
 * (desk@carfix.demo, the six desk people meena@ sanjay@ anjali@ fatima@
 * thomas@ lakshmi@carfix.demo, and mechanic1..4@carfix.demo); tokens live in memory.
 *
 *   -> staff: { email, role: 'desk' | 'mechanic', mechanicId, displayName, profile }
 *
 * `profile` (the staff row's jsonb column, supabase/migrations/20261213140000_staff_profile.sql)
 * is a desk person's { speaks: ['ta', 'kn', 'en'], lead: true, shift: 'On till 9 pm' }:
 * server/team.js uses it to offer callers to someone who speaks their language.
 */

const crypto = require('node:crypto');
const config = require('./config');
const { createClient } = require('./supabase');

const CHECK_MS = 60_000; // how long a token check is trusted before asking Supabase again
const LOCAL_TOKEN_MS = 12 * 3600 * 1000;
const MAX_CACHE = 2000;

class StaffError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

let client = null;
const supabase = () => client || (client = createClient({ url: config.supabaseUrl, secretKey: config.supabaseSecretKey, publishableKey: config.supabasePublishableKey, timeoutMs: config.supabaseTimeoutMs }));
/** Tests point this at a fake Supabase. */
function useClient(c) {
  client = c;
  checked.clear();
}

const hash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const normEmail = (email) => String(email || '').trim().toLowerCase().slice(0, 200);
const isEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

/** The `exp` of a JWT, in ms, read without checking it (Supabase checks it). Only bounds the cache. */
function jwtExpiry(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

const publicStaff = (row) => ({
  email: row.email,
  role: row.role,
  mechanicId: row.role === 'mechanic' ? row.mechanic_id || null : null,
  displayName: row.display_name || null,
  profile: row.profile && typeof row.profile === 'object' ? row.profile : null,
});

async function staffRow(email) {
  const rows = await supabase().select('staff', 'email', email);
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || row.active === false || !['desk', 'mechanic'].includes(row.role)) return null;
  if (row.role === 'mechanic' && !row.mechanic_id) return null;
  return publicStaff(row);
}

/* ---------- without Supabase: the passcode, and the built-in emails ---------- */

const { DEFAULT_ROSTER } = require('./team');

const LOCAL_STAFF = {
  'desk@carfix.demo': { role: 'desk', mechanicId: null, displayName: 'Service desk', profile: null },
  ...Object.fromEntries(
    DEFAULT_ROSTER.map((p) => [p.email, { role: 'desk', mechanicId: null, displayName: p.name, profile: { speaks: p.speaks, lead: p.lead, shift: p.shift } }]),
  ),
  ...Object.fromEntries([1, 2, 3, 4].map((n) => [`mechanic${n}@carfix.demo`, { role: 'mechanic', mechanicId: `m${n}`, displayName: null, profile: null }])),
};
const localTokens = new Map(); // hash -> { staff, exp }

function passcodeMatches(given) {
  if (!config.staffPasscode) return true;
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(config.staffPasscode);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ---------- sign in, check, sign out ---------- */

const checked = new Map(); // hash(token) -> { staff, until, exp }

function remember(token, staff, exp) {
  if (checked.size >= MAX_CACHE) checked.delete(checked.keys().next().value);
  checked.set(hash(token), { staff, until: Date.now() + CHECK_MS, exp });
}

/** Email and password -> { role, mechanicId, displayName, token, expiresAt, refreshToken? }. Throws StaffError. */
async function login(rawEmail, password) {
  const email = normEmail(rawEmail);
  if (!isEmail(email) || !password || String(password).length > 200) throw new StaffError(400, 'Enter your email and password.', 'bad_login');

  if (!config.supabaseEnabled) {
    const who = LOCAL_STAFF[email];
    if (!who || !passcodeMatches(password)) throw new StaffError(401, 'That email or password is not right.', 'bad_login');
    const token = crypto.randomBytes(24).toString('base64url');
    const staff = { email, ...who };
    const exp = Date.now() + LOCAL_TOKEN_MS;
    localTokens.set(hash(token), { staff, exp });
    return { ...withoutEmail(staff), email, token, expiresAt: exp };
  }

  let session;
  try {
    session = await supabase().auth.password(email, String(password));
  } catch (err) {
    if (err.status === 400 || err.status === 401 || err.status === 422) throw new StaffError(401, 'That email or password is not right.', 'bad_login');
    if (err.status === 429) throw new StaffError(429, 'Too many sign-in attempts. Wait a minute and try again.', 'rate_limited');
    console.warn(`[staff] sign-in check failed: ${err.message}`);
    throw new StaffError(503, "Can't check the sign-in right now. Try again in a moment.", 'auth_unavailable');
  }
  const staff = await staffRow(normEmail(session.user?.email || email)).catch((err) => {
    console.warn(`[staff] staff lookup failed: ${err.message}`);
    throw new StaffError(503, "Can't check the sign-in right now. Try again in a moment.", 'auth_unavailable');
  });
  if (!staff) throw new StaffError(403, 'This account is not set up for CarFix staff, or it is switched off. Ask the owner.', 'not_staff');
  const exp = session.expires_at ? session.expires_at * 1000 : Date.now() + (session.expires_in || 3600) * 1000;
  remember(session.access_token, staff, exp);
  return { ...withoutEmail(staff), email: staff.email, token: session.access_token, expiresAt: exp, refreshToken: session.refresh_token || null };
}

const withoutEmail = ({ email, ...rest }) => rest; // eslint-disable-line no-unused-vars

/** A new access token before the old one runs out (Supabase only). */
async function refresh(refreshToken) {
  if (!config.supabaseEnabled) throw new StaffError(400, 'Nothing to refresh.', 'bad_login');
  if (!refreshToken || String(refreshToken).length > 500) throw new StaffError(401, 'Please sign in again.', 'staff_signed_out');
  let session;
  try {
    session = await supabase().auth.refresh(String(refreshToken));
  } catch (err) {
    if (err.status && err.status < 500 && err.status !== 429) throw new StaffError(401, 'Please sign in again.', 'staff_signed_out');
    throw new StaffError(503, "Can't check the sign-in right now. Try again in a moment.", 'auth_unavailable');
  }
  const staff = await staffRow(normEmail(session.user?.email));
  if (!staff) throw new StaffError(401, 'Please sign in again.', 'staff_signed_out');
  const exp = session.expires_at ? session.expires_at * 1000 : Date.now() + (session.expires_in || 3600) * 1000;
  remember(session.access_token, staff, exp);
  return { ...withoutEmail(staff), email: staff.email, token: session.access_token, expiresAt: exp, refreshToken: session.refresh_token || null };
}

/** Who this token belongs to, or null (expired, signed out, no longer staff). Throws StaffError 503 if Supabase cannot be asked. */
async function verify(token) {
  token = String(token || '');
  if (!token || token.length > 4096) return null;
  const key = hash(token);
  if (!config.supabaseEnabled) {
    const t = localTokens.get(key);
    if (!t || t.exp <= Date.now()) {
      localTokens.delete(key);
      return null;
    }
    return t.staff;
  }
  const now = Date.now();
  const exp = jwtExpiry(token);
  if (exp && exp <= now) {
    checked.delete(key);
    return null;
  }
  const hit = checked.get(key);
  if (hit && hit.until > now && (!hit.exp || hit.exp > now)) return hit.staff;
  let user;
  try {
    user = await supabase().auth.user(token);
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      checked.delete(key);
      return null;
    }
    console.warn(`[staff] token check failed: ${err.message}`);
    throw new StaffError(503, "Can't check the sign-in right now. Try again in a moment.", 'auth_unavailable');
  }
  let staff;
  try {
    staff = await staffRow(normEmail(user && user.email));
  } catch (err) {
    console.warn(`[staff] staff lookup failed: ${err.message}`);
    throw new StaffError(503, "Can't check the sign-in right now. Try again in a moment.", 'auth_unavailable');
  }
  if (!staff) {
    checked.delete(key);
    return null;
  }
  remember(token, staff, exp);
  return staff;
}

async function logout(token) {
  token = String(token || '');
  if (!token) return;
  checked.delete(hash(token));
  localTokens.delete(hash(token));
  if (config.supabaseEnabled) await supabase().auth.logout(token).catch(() => {});
}

setInterval(() => {
  const now = Date.now();
  for (const [k, t] of localTokens) if (t.exp <= now) localTokens.delete(k);
  for (const [k, c] of checked) if (c.until <= now) checked.delete(k);
}, 10 * 60 * 1000).unref();

module.exports = { login, refresh, verify, logout, useClient, passcodeMatches, StaffError, LOCAL_STAFF };
