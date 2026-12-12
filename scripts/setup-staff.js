'use strict';

/**
 * Creates the staff accounts in Supabase: the shared service desk account, the
 * six desk people (Meena, Sanjay, Anjali, Fatima, Thomas, Lakshmi; each signs
 * in as themselves) and four mechanics (Bengaluru's m1 to m4). Uses
 * SUPABASE_URL and SUPABASE_SECRET_KEY from .env.
 *
 *   node scripts/setup-staff.js
 *   node scripts/setup-staff.js --desk=asha@example.com --meena=meena@example.com --mechanic2=ravi@example.com
 *   node scripts/setup-staff.js --reset-passwords      new passwords for all of them
 *
 * For each account it makes a Supabase Auth user (email already confirmed, so
 * no email is sent) and a row in `staff` (role, mechanic_id, display name, and
 * for a desk person their profile: languages, desk lead, shift). Apply
 * supabase/migrations/20261213140000_staff_profile.sql first; without the
 * profile column the rows are made without it (and the server uses the
 * built-in languages for the six names).
 * Passwords are made here and printed ONCE, below; they are not saved
 * anywhere. Copy them now and hand them out.
 *
 * Safe to run again: an account that exists keeps its password, and a staff
 * row that exists is left as it is (an account switched off stays off),
 * unless --reset-passwords is given (passwords only).
 */

const crypto = require('node:crypto');
const config = require('../server/config');
const { createClient } = require('../server/supabase');
const { CITY_TEAMS } = require('../server/bookings');
const { DEFAULT_ROSTER } = require('../server/team');

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(`Usage: node scripts/setup-staff.js [--desk=EMAIL] [${DEFAULT_ROSTER.map((p) => `--${p.id}=EMAIL`).join(' ')}] [--mechanic1=EMAIL ... --mechanic4=EMAIL] [--reset-passwords]`);
  process.exit(0);
}
const flag = (name) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3).trim().toLowerCase() : null;
};
const PEOPLE = DEFAULT_ROSTER.map((p) => p.id);
const unknown = args.filter((a) => !new RegExp(`^--(desk|${PEOPLE.join('|')}|mechanic[1-4])=.+$`).test(a) && a !== '--reset-passwords');
if (unknown.length) {
  console.error(`Unknown option: ${unknown.join(' ')}. Try --help.`);
  process.exit(2);
}
const resetPasswords = args.includes('--reset-passwords');

if (!config.supabaseUrl || !config.supabaseSecretKey) {
  console.error('Set SUPABASE_URL and SUPABASE_SECRET_KEY in .env first (Supabase > Project Settings > API Keys).');
  process.exit(1);
}

const team = CITY_TEAMS.bengaluru.mechanics;
const ACCOUNTS = [
  { email: flag('desk') || 'desk@carfix.demo', role: 'desk', mechanicId: null, displayName: 'Service desk' },
  ...DEFAULT_ROSTER.map((p) => ({ email: flag(p.id) || p.email, role: 'desk', mechanicId: null, displayName: p.name, profile: { speaks: p.speaks, lead: p.lead, shift: p.shift } })),
  ...team.map((m, i) => ({ email: flag(`mechanic${i + 1}`) || `mechanic${i + 1}@carfix.demo`, role: 'mechanic', mechanicId: m.id, displayName: m.firstName })),
];
for (const a of ACCOUNTS) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email)) {
    console.error(`Not an email address: ${a.email}`);
    process.exit(2);
  }
}

// Long, random, and easy to read out: no 0/O or 1/l/I.
function newPassword() {
  const letters = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const pick = () => letters[crypto.randomInt(letters.length)];
  return Array.from({ length: 3 }, () => Array.from({ length: 5 }, pick).join('')).join('-');
}

async function allUsers(client) {
  const users = [];
  for (let page = 1; ; page++) {
    const result = await client.auth.admin.listUsers(page, 200);
    const list = (result && result.users) || [];
    users.push(...list);
    if (list.length < 200) return users;
  }
}

let profileColumn = true; // false once Supabase says staff has no profile column
const noProfileColumn = (err) => /profile/i.test(String(err && err.message)) && /column|schema/i.test(String(err && err.message));

async function main() {
  const client = createClient({ url: config.supabaseUrl, secretKey: config.supabaseSecretKey, publishableKey: config.supabasePublishableKey, timeoutMs: 15000 });
  const users = new Map((await allUsers(client)).map((u) => [String(u.email || '').toLowerCase(), u]));
  const staffRows = (await client.selectAll('staff', { order: 'email' })) || [];
  const report = [];
  let problems = 0;

  for (const a of ACCOUNTS) {
    let password = null;
    let note;
    const user = users.get(a.email);
    if (!user) {
      password = newPassword();
      await client.auth.admin.createUser({ email: a.email, password, email_confirm: true, user_metadata: { role: a.role, mechanic_id: a.mechanicId } });
      note = 'created';
    } else if (resetPasswords) {
      password = newPassword();
      await client.auth.admin.updateUser(user.id, { password, email_confirm: true });
      note = 'password reset';
    } else {
      if (!user.email_confirmed_at) await client.auth.admin.updateUser(user.id, { email_confirm: true });
      note = 'already there, password unchanged';
    }

    const row = staffRows.find((r) => String(r.email).toLowerCase() === a.email);
    const holder = a.mechanicId && staffRows.find((r) => r.mechanic_id === a.mechanicId && String(r.email).toLowerCase() !== a.email);
    if (holder) {
      note += `; NOT added to staff: ${a.mechanicId} already belongs to ${holder.email} (change or delete that row in Supabase, then run this again)`;
      problems += 1;
    } else if (!row) {
      const fresh = { email: a.email, role: a.role, mechanic_id: a.mechanicId, display_name: a.displayName, active: true };
      if (a.profile && profileColumn) {
        try {
          await client.insert('staff', [{ ...fresh, profile: a.profile }]);
        } catch (err) {
          if (!noProfileColumn(err)) throw err;
          profileColumn = false;
          await client.insert('staff', [fresh]);
        }
      } else await client.insert('staff', [fresh]);
      note += profileColumn || !a.profile ? '; staff row added' : '; staff row added WITHOUT languages (apply the staff_profile migration, then run this again)';
    } else {
      // A desk person whose row has no languages yet (made before the profile column): add them.
      const empty = !row.profile || !Object.keys(row.profile).length;
      if (a.profile && profileColumn && 'profile' in row && empty && row.role === 'desk') {
        await client.upsert('staff', [{ email: row.email, role: row.role, mechanic_id: row.mechanic_id || null, display_name: row.display_name || a.displayName, active: row.active !== false, profile: a.profile }], 'email');
        note += '; languages added';
      } else if (a.profile && !('profile' in row)) note += '; no profile column yet (apply the staff_profile migration, then run this again)';
      if (row.role !== a.role || (row.mechanic_id || null) !== a.mechanicId) {
        note += `; staff row left as it is (it says ${row.role}${row.mechanic_id ? ` ${row.mechanic_id}` : ''})`;
        problems += 1;
      }
      if (row.active === false) note += '; switched off in staff (active = false)';
    }
    report.push({ ...a, password, note });
  }

  console.log('\nCarFix staff accounts\n');
  for (const r of report) {
    const who = r.role === 'desk' ? (r.profile ? `Desk: ${r.displayName}${r.profile.lead ? ' (lead)' : ''}` : 'Service desk') : `Mechanic ${r.mechanicId} (${r.displayName})`;
    console.log(`  ${who.padEnd(26)} ${r.email.padEnd(28)} ${r.password ? `password: ${r.password}` : ''}`);
    console.log(`  ${''.padEnd(26)} ${r.note}`);
  }
  if (report.some((r) => r.password)) {
    console.log('\nThese passwords are shown only now and are not saved anywhere. Copy them and hand them out.');
    console.log('Lost one? Run again with --reset-passwords (or reset it in Supabase > Authentication > Users).');
  }
  console.log('Sign in at /desk (the desk) and /mechanic (the mechanics).\n');
  if (problems) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`Could not set up the staff accounts: ${err.message}`);
  process.exit(1);
});
