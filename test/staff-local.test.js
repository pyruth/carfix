'use strict';

// Without Supabase: the email sign-in still works on a laptop, with the
// built-in emails and STAFF_PASSCODE as the password, and the same role checks.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers');
const { start, server } = require('../server/index');

let base;
test.before(async () => {
  const s = await start(0);
  base = `http://127.0.0.1:${s.address().port}`;
});
test.after(() => server.close());

const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('Built-in emails with the passcode; a mechanic only sees their own jobs', async () => {
  const cfg = await (await fetch(`${base}/api/config`)).json();
  assert.equal(cfg.staffAuth, 'passcode');
  assert.equal((await post('/api/staff/login', { email: 'desk@carfix.demo', password: 'wrong' })).status, 401);
  assert.equal((await post('/api/staff/login', { email: 'someone@carfix.demo', password: 'test-pass' })).status, 401);

  const desk = await (await post('/api/staff/login', { email: 'desk@carfix.demo', password: 'test-pass' })).json();
  assert.equal(desk.role, 'desk');
  assert.equal((await fetch(`${base}/api/desk`, { headers: { 'x-staff-token': desk.token } })).status, 200);

  const m2 = await (await post('/api/staff/login', { email: 'mechanic2@carfix.demo', password: 'test-pass' })).json();
  assert.equal(m2.mechanicId, 'm2');
  const H = { 'x-staff-token': m2.token };
  assert.equal((await fetch(`${base}/api/mechanic/m2/jobs`, { headers: H })).status, 200);
  assert.equal((await fetch(`${base}/api/mechanic/m1/jobs`, { headers: H })).status, 403);
  assert.equal((await fetch(`${base}/api/desk`, { headers: H })).status, 403);

  await post('/api/staff/logout', {}, H);
  assert.equal((await fetch(`${base}/api/mechanic/m2/jobs`, { headers: H })).status, 401);
  // The shared passcode header still works, as before.
  assert.equal((await fetch(`${base}/api/desk`, { headers: { 'x-staff-pass': 'test-pass' } })).status, 200);
});
