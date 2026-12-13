'use strict';

/**
 * Voice session tokens: a short signed note that says who may open a voice
 * socket, and for which call. HMAC-SHA256, no library.
 *
 *   mint(claims, ttlSeconds)   -> 'v1.<payload>.<signature>'
 *   verify(token)              -> the claims, or throws a TokenError whose
 *                                 code is missing, malformed, bad_signature,
 *                                 expired or bad_claims
 *
 * Claims: { sid, role: 'customer'|'desk', sub, phone?, lang,
 *           direction: 'inbound'|'outbound', visitId?, mode?, jobId?, exp }
 *   mode 'ondemand' (with jobId): a call from the on-demand page /go
 *   (contracts/ondemand.md); the session runs the on-demand agent.
 *   sub is the identity the app holds: the customer id, or the desk user.
 *   exp is in seconds since 1970, like a JWT.
 *
 * The secret is VOICE_TOKEN_SECRET. Without it each process makes a random
 * secret (so tokens stop working after a restart) and says so once.
 */

const crypto = require('node:crypto');
require('../config'); // loads .env, so VOICE_TOKEN_SECRET can live there too
const { LANGUAGE_IDS } = require('../phrases');

const VERSION = 'v1';
const ROLES = ['customer', 'desk'];
const DIRECTIONS = ['inbound', 'outbound'];
const MAX_TTL_SECONDS = 24 * 60 * 60;
const MAX_TOKEN_CHARS = 2048;

class TokenError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'TokenError';
    this.code = code;
  }
}

let secret = null;

function getSecret() {
  if (secret) return secret;
  const fromEnv = String(process.env.VOICE_TOKEN_SECRET || '').trim();
  if (fromEnv) {
    if (fromEnv.length < 32) console.warn('[voice] VOICE_TOKEN_SECRET is shorter than 32 characters; use a long random value.');
    secret = Buffer.from(fromEnv, 'utf8');
  } else {
    console.warn('[voice] VOICE_TOKEN_SECRET is not set: using a random secret, so voice tokens stop working when the server restarts.');
    secret = crypto.randomBytes(32);
  }
  return secret;
}

const sign = (body) => crypto.createHmac('sha256', getSecret()).update(body).digest();
const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;

/** Check the claims and return a clean copy with only the known fields. */
function checkClaims(c) {
  const fail = (why) => {
    throw new TokenError('bad_claims', why);
  };
  if (!c || typeof c !== 'object') fail('claims must be an object');
  if (!isText(c.sid, 64) || !/^[\w-]+$/.test(c.sid)) fail('sid must be a short id');
  if (!ROLES.includes(c.role)) fail('role must be customer or desk');
  if (!isText(c.sub, 128)) fail('sub must name the customer or the desk user');
  if (!LANGUAGE_IDS.includes(c.lang)) fail(`lang must be one of ${LANGUAGE_IDS.join(', ')}`);
  const direction = c.direction == null ? 'inbound' : c.direction;
  if (!DIRECTIONS.includes(direction)) fail('direction must be inbound or outbound');
  if (c.phone != null && !/^\+?[0-9]{6,15}$/.test(String(c.phone))) fail('phone must be digits, with an optional +');
  if (c.visitId != null && !isText(c.visitId, 64)) fail('visitId must be a short string');
  if (c.role === 'customer' && direction === 'outbound' && c.visitId == null) fail('an outbound call needs a visitId');
  if (c.mode != null && c.mode !== 'ondemand') fail('mode must be ondemand when given');
  if (c.jobId != null && (!isText(c.jobId, 64) || !/^[\w-]+$/.test(c.jobId))) fail('jobId must be a short id');
  if (c.mode === 'ondemand' && c.jobId == null) fail('an on-demand call needs a jobId');
  if (!Number.isInteger(c.exp) || c.exp <= 0) fail('exp must be whole seconds');

  const clean = { sid: c.sid, role: c.role, sub: c.sub, lang: c.lang, direction, exp: c.exp };
  if (c.phone != null) clean.phone = String(c.phone);
  if (c.visitId != null) clean.visitId = c.visitId;
  if (c.mode != null) clean.mode = c.mode;
  if (c.jobId != null) clean.jobId = c.jobId;
  return clean;
}

/** A signed token for these claims, valid for ttlSeconds. A missing sid is made up. */
function mint(claims, ttlSeconds, { now = Date.now() } = {}) {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > MAX_TTL_SECONDS) {
    throw new TokenError('bad_claims', `ttlSeconds must be between 1 and ${MAX_TTL_SECONDS}`);
  }
  const clean = checkClaims({
    ...claims,
    sid: claims && claims.sid != null ? claims.sid : `vs_${crypto.randomBytes(9).toString('base64url')}`,
    exp: Math.floor(now / 1000) + Math.ceil(ttlSeconds),
  });
  const body = `${VERSION}.${Buffer.from(JSON.stringify(clean)).toString('base64url')}`;
  return `${body}.${sign(body).toString('base64url')}`;
}

/** The claims inside a token, after checking its signature and expiry. */
function verify(token, { now = Date.now() } = {}) {
  if (token == null || token === '') throw new TokenError('missing');
  if (typeof token !== 'string' || token.length > MAX_TOKEN_CHARS) throw new TokenError('malformed');
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== VERSION || !parts[1] || !parts[2]) throw new TokenError('malformed');

  // Check the signature before reading anything inside the token.
  const expected = sign(`${parts[0]}.${parts[1]}`);
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) throw new TokenError('bad_signature');

  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw new TokenError('malformed');
  }
  const clean = checkClaims(claims);
  if (clean.exp * 1000 <= now) throw new TokenError('expired');
  return clean;
}

module.exports = { mint, verify, TokenError, checkClaims, MAX_TTL_SECONDS };
