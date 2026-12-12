'use strict';

// Tests never call the real Claude or Sarvam APIs, even if a .env file with
// keys exists: an empty value here wins over the .env file.
process.env.ANTHROPIC_API_KEY = '';
process.env.SARVAM_API_KEY = '';
// Nothing is written to disk, and the staff screens ask for a passcode.
process.env.DATABASE_FILE = ':memory:';
process.env.STAFF_PASSCODE = 'test-pass';
// Never the real Supabase project, even when .env has its keys: data stays in
// SQLite and staff use the passcode (test/supabase-*.test.js use a fake Supabase).
process.env.SUPABASE_URL = '';
process.env.SUPABASE_SECRET_KEY = '';
process.env.SUPABASE_PUBLISHABLE_KEY = '';

const call = require('../server/call');
const bookings = require('../server/bookings');

// 11:00 in the morning, Bangalore time, so appointment slots are predictable.
const MORNING = new Date('2026-12-01T05:30:00Z');
call.setClock(() => MORNING);

/** Play a list of caller lines and return the last reply. */
async function play(lang, lines, { customer = null } = {}) {
  const first = call.startCall({ lang, customer });
  let last = first;
  for (const line of lines) last = await call.handleTurn(first.callId, line);
  return last;
}

let phones = 0;
/** A signed-up customer with a fresh number. */
function customer(city = 'bengaluru', name = 'Test') {
  phones += 1;
  return bookings.signUp({ phone: `98${String(phones).padStart(8, '0')}`, name, city });
}

module.exports = { call, bookings, play, customer, MORNING };
