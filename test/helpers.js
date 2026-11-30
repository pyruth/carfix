'use strict';

// Tests never call the real Claude or Sarvam APIs, even if a .env file with
// keys exists: an empty value here wins over the .env file.
process.env.ANTHROPIC_API_KEY = '';
process.env.SARVAM_API_KEY = '';

const call = require('../server/call');

// 11:00 in the morning, Bangalore time, so appointment slots are predictable.
const MORNING = new Date('2026-12-01T05:30:00Z');
call.setClock(() => MORNING);

/** Play a list of caller lines and return the last reply. */
async function play(lang, lines, deskId = 'test-desk') {
  const first = call.startCall({ lang, deskId });
  let last = first;
  for (const line of lines) last = await call.handleTurn(first.callId, line);
  return last;
}

module.exports = { call, play, MORNING };
