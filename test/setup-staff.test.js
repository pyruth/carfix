'use strict';

// scripts/setup-staff.js against a fake Supabase: eleven accounts (the desk, the six desk
// people with their languages, four mechanics), passwords printed once, staff rows, and
// safe to run again.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createFakeSupabase } = require('./fake-supabase');

const fake = createFakeSupabase();
const SCRIPT = path.join(__dirname, '..', 'scripts', 'setup-staff.js');

function run(...args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, ...args],
      // Explicit values win over .env, so this never reaches the real project.
      { env: { ...process.env, SUPABASE_URL: fake.url, SUPABASE_SECRET_KEY: fake.SECRET, SUPABASE_PUBLISHABLE_KEY: fake.PUBLISHABLE, DATABASE_FILE: ':memory:' } },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }),
    );
  });
}
const passwordsIn = (out) => [...out.matchAll(/password: (\S+)/g)].map((m) => m[1]);

test.before(() => fake.listen());
test.after(() => fake.close());

const DESK_PEOPLE = ['meena', 'sanjay', 'anjali', 'fatima', 'thomas', 'lakshmi'];
const M1 = 1 + DESK_PEOPLE.length; // mechanic1's line: after the desk and the six people

test('Creates the desk, the six desk people and four mechanics, confirmed, with staff rows; prints each password once', async () => {
  const first = await run();
  assert.equal(first.code, 0, first.stderr);
  const passwords = passwordsIn(first.stdout);
  assert.equal(passwords.length, 11);
  assert.equal(new Set(passwords).size, 11);
  for (const p of passwords) assert.ok(p.length >= 15);
  const emails = ['desk@carfix.demo', ...DESK_PEOPLE.map((p) => `${p}@carfix.demo`), 'mechanic1@carfix.demo', 'mechanic2@carfix.demo', 'mechanic3@carfix.demo', 'mechanic4@carfix.demo'];
  assert.deepEqual([...fake.users.keys()].sort(), [...emails].sort());
  for (const u of fake.users.values()) assert.ok(u.email_confirmed_at, `${u.email} confirmed`);
  assert.deepEqual(
    fake.tables.staff.map((r) => [r.email, r.role, r.mechanic_id, r.active]).sort(),
    [
      ...DESK_PEOPLE.map((p) => [`${p}@carfix.demo`, 'desk', null, true]),
      ['desk@carfix.demo', 'desk', null, true],
      ['mechanic1@carfix.demo', 'mechanic', 'm1', true],
      ['mechanic2@carfix.demo', 'mechanic', 'm2', true],
      ['mechanic3@carfix.demo', 'mechanic', 'm3', true],
      ['mechanic4@carfix.demo', 'mechanic', 'm4', true],
    ].sort(),
  );
  // Each desk person's languages, lead flag and shift are on their row.
  const meena = fake.tables.staff.find((r) => r.email === 'meena@carfix.demo');
  assert.deepEqual(meena.profile, { speaks: ['ta', 'kn', 'en'], lead: true, shift: 'On till 9 pm' });
  assert.equal(meena.display_name, 'Meena');
  assert.equal(fake.tables.staff.find((r) => r.email === 'fatima@carfix.demo').profile.lead, false);
  assert.equal(fake.tables.staff.find((r) => r.email === 'mechanic1@carfix.demo').profile, undefined, 'mechanics have no profile');
  assert.equal(fake.users.get('mechanic1@carfix.demo').password, passwords[M1]);

  // Again: nothing changes, nothing printed.
  fake.tables.staff.find((r) => r.email === 'mechanic4@carfix.demo').active = false;
  const again = await run();
  assert.equal(again.code, 0);
  assert.equal(passwordsIn(again.stdout).length, 0);
  assert.equal(fake.users.get('mechanic1@carfix.demo').password, passwords[M1]);
  assert.equal(fake.tables.staff.length, 11);
  assert.equal(fake.tables.staff.find((r) => r.email === 'mechanic4@carfix.demo').active, false, 'an account switched off stays off');
  assert.match(again.stdout, /switched off/);

  // --reset-passwords: new passwords for all of them.
  const reset = await run('--reset-passwords');
  const fresh = passwordsIn(reset.stdout);
  assert.equal(fresh.length, 11);
  assert.equal(fake.users.get('mechanic1@carfix.demo').password, fresh[M1]);
  assert.notEqual(fresh[M1], passwords[M1]);
});

test('Emails can be chosen; a mechanic id already taken by another email is reported, not overwritten', async () => {
  const out = await run('--mechanic2=ravi@garage.example');
  assert.equal(out.code, 1);
  assert.match(out.stdout, /m2 already belongs to mechanic2@carfix\.demo/);
  assert.ok(fake.users.has('ravi@garage.example'), 'the sign-in exists; the staff row waits');
  assert.equal(fake.tables.staff.find((r) => r.mechanic_id === 'm2').email, 'mechanic2@carfix.demo');
  assert.equal((await run('--desk=not-an-email')).code, 2);
  assert.equal((await run('--meena=not-an-email')).code, 2);
  assert.equal((await run('--bogus')).code, 2);
});
