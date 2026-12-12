'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
require('./voice-helpers');
const { mint, verify, TokenError } = require('../server/voice/token');

const customer = { role: 'customer', sub: 'cust-42', phone: '+919876543210', lang: 'kn', direction: 'inbound' };

test('A minted token verifies and carries its claims', () => {
  const now = Date.now();
  const tok = mint(customer, 300, { now });
  assert.match(tok, /^v1\.[\w-]+\.[\w-]+$/);
  const claims = verify(tok, { now });
  assert.equal(claims.role, 'customer');
  assert.equal(claims.sub, 'cust-42');
  assert.equal(claims.phone, '+919876543210');
  assert.equal(claims.lang, 'kn');
  assert.equal(claims.direction, 'inbound');
  assert.match(claims.sid, /^vs_[\w-]+$/); // made up when not given
  assert.equal(claims.exp, Math.floor(now / 1000) + 300);
});

test('Desk and outbound tokens; an outbound customer call needs a visit', () => {
  const desk = verify(mint({ role: 'desk', sub: 'asha@carfix.in', lang: 'en', sid: 'desk-1' }, 60));
  assert.equal(desk.role, 'desk');
  assert.equal(desk.sid, 'desk-1');
  const out = verify(mint({ ...customer, direction: 'outbound', visitId: 'visit-9' }, 60));
  assert.equal(out.visitId, 'visit-9');
  assert.throws(() => mint({ ...customer, direction: 'outbound' }, 60), (err) => err instanceof TokenError && err.code === 'bad_claims');
});

test('Bad claims are refused when minting', () => {
  const bad = [
    { ...customer, role: 'admin' },
    { ...customer, lang: 'fr' },
    { ...customer, sub: '' },
    { ...customer, phone: 'call me' },
    { ...customer, direction: 'sideways' },
    { ...customer, sid: 'has spaces' },
  ];
  for (const claims of bad) assert.throws(() => mint(claims, 60), (err) => err.code === 'bad_claims', JSON.stringify(claims));
  assert.throws(() => mint(customer, 0), (err) => err.code === 'bad_claims');
  assert.throws(() => mint(customer, 10 * 24 * 3600), (err) => err.code === 'bad_claims');
});

test('An expired token is refused', () => {
  const now = Date.now();
  const tok = mint(customer, 60, { now });
  assert.equal(verify(tok, { now: now + 59_000 }).sub, 'cust-42');
  assert.throws(() => verify(tok, { now: now + 61_000 }), (err) => err instanceof TokenError && err.code === 'expired');
});

test('A tampered token is refused', () => {
  const tok = mint(customer, 60);
  const [v, payload, sig] = tok.split('.');

  // Change the payload: make the caller a desk user.
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  const forged = Buffer.from(JSON.stringify({ ...claims, role: 'desk' })).toString('base64url');
  assert.throws(() => verify(`${v}.${forged}.${sig}`), (err) => err.code === 'bad_signature');

  // Change one character of the signature.
  const flipped = sig[0] === 'A' ? `B${sig.slice(1)}` : `A${sig.slice(1)}`;
  assert.throws(() => verify(`${v}.${payload}.${flipped}`), (err) => err.code === 'bad_signature');

  // A signature of the wrong length.
  assert.throws(() => verify(`${v}.${payload}.${sig.slice(0, 10)}`), (err) => err.code === 'bad_signature');
});

test('Malformed and missing tokens are refused with their own codes', () => {
  assert.throws(() => verify(''), (err) => err.code === 'missing');
  assert.throws(() => verify(null), (err) => err.code === 'missing');
  assert.throws(() => verify('not-a-token'), (err) => err.code === 'malformed');
  assert.throws(() => verify('v2.abc.def'), (err) => err.code === 'malformed');
  assert.throws(() => verify(`v1.${'a'.repeat(3000)}.b`), (err) => err.code === 'malformed');
});
