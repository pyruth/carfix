'use strict';

// Claude, with a stand-in client: no network, no cost.
const test = require('node:test');
const assert = require('node:assert/strict');
const { call, booked: isBooked } = require('./helpers');
const config = require('../server/config');
const brain = require('../server/brain');

function fakeClaude(replies) {
  const requests = [];
  brain.setClient({
    beta: {
      messages: {
        create: async (params) => {
          requests.push(params);
          const next = replies.shift();
          if (next instanceof Error) throw next;
          if (next && next.stop_reason) return { ...next, content: next.content || [] };
          return { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(next) }] };
        },
      },
    },
  });
  return requests;
}

const blank = {
  language: 'en', emergency: false, complaint: false, wants_human: false, repeat: false, job_codes: [],
  confidence: 'low', follow_up_question: null, likely_causes: null, problem_summary: null, car: null,
  area: null, choice: null, yes_no: null, handoff_note: null,
};

test.beforeEach(() => {
  config.claudeEnabled = true;
  config.anthropicKey = 'test-key';
});
test.afterEach(() => {
  config.claudeEnabled = false;
  config.anthropicKey = '';
});

test('Claude asks a follow-up question, then picks the job', async () => {
  const requests = fakeClaude([
    { ...blank, job_codes: ['ENG-DIAG', 'START-DIAG'], confidence: 'medium', follow_up_question: 'Does it switch off while driving, or only when you stop?', problem_summary: 'Car switches off repeatedly.' },
    { ...blank, job_codes: ['START-DIAG'], confidence: 'high', likely_causes: 'the alternator or battery', problem_summary: 'Switches off at signals; battery light on.' },
  ]);
  const start = call.startCall({ lang: 'en' });
  const first = await call.handleTurn(start.callId, 'my car is getting turned off repeatedly');
  assert.equal(first.say, 'Does it switch off while driving, or only when you stop?');
  assert.equal(first.agent.step, 'problem');
  assert.equal(first.agent.understoodBy, 'claude');

  const second = await call.handleTurn(start.callId, 'only at signals, and the battery light comes on');
  assert.equal(second.agent.job.code, 'START-DIAG');
  assert.equal(second.agent.summary, 'Switches off at signals; battery light on.');
  assert.equal(second.agent.followUps, 1);

  // The request is shaped as the docs say.
  const req = requests[0];
  assert.equal(req.model, 'claude-opus-5-5');
  assert.equal(req.output_config.format.type, 'json_schema');
  assert.equal(req.output_config.effort, 'low');
  assert.equal(req.fallbacks, 'default');
  assert.ok(req.betas.includes('server-side-fallback-2026-07-01'));
  assert.equal(req.system[0].cache_control.type, 'ephemeral');
  assert.match(req.messages[0].content, /The caller just said: """my car is getting turned off repeatedly"""/);
});

test('No more than two follow-up questions', async () => {
  const ask = { ...blank, job_codes: ['ENG-DIAG'], confidence: 'medium', follow_up_question: 'Any warning light?' };
  fakeClaude([ask, ask, ask]);
  const start = call.startCall({ lang: 'en' });
  await call.handleTurn(start.callId, 'strange problem');
  await call.handleTurn(start.callId, 'not sure');
  const third = await call.handleTurn(start.callId, 'still not sure');
  assert.equal(third.agent.job.code, 'ENG-DIAG');
  assert.equal(third.agent.step, 'car');
});

test('If Claude fails, refuses or is cut off, the rules carry the call', async () => {
  for (const failure of [new Error('network down'), { stop_reason: 'refusal' }, { stop_reason: 'max_tokens' }]) {
    fakeClaude([failure]);
    const start = call.startCall({ lang: 'en' });
    const r = await call.handleTurn(start.callId, 'AC is not cooling');
    assert.equal(r.agent.understoodBy, 'rules');
    assert.equal(r.agent.job.code, 'AC-SVC');
  }
});

test('A "no" heard by the rules can never become a booking', async () => {
  fakeClaude([
    { ...blank, job_codes: ['WASH'], confidence: 'high', car: 'Volkswagen Polo', area: 'BTM Layout' },
    { ...blank, yes_no: 'yes' },
  ]);
  const start = call.startCall({ lang: 'en' });
  const quoted = await call.handleTurn(start.callId, 'wash my Polo in BTM');
  assert.equal(quoted.agent.step, 'choose');
  const r = await call.handleTurn(start.callId, 'no, do not book');
  assert.equal(r.agent.booking, null);
});

test('An emergency heard by either side transfers', async () => {
  fakeClaude([{ ...blank, emergency: true, handoff_note: 'Smoke and burning smell from the bonnet on Hosur Road.' }]);
  const start = call.startCall({ lang: 'en' });
  const r = await call.handleTurn(start.callId, 'there is a strange haze and a hot smell coming out of the bonnet');
  assert.equal(r.agent.handoffReason, 'emergency');
  assert.equal(r.agent.handoffNote, 'Smoke and burning smell from the bonnet on Hosur Road.');
});

test('Claude\'s yes after a change of time books the new time', async () => {
  fakeClaude([{ ...blank, job_codes: ['BRK-SVC'], confidence: 'high', car: 'Toyota Innova', area: 'Koramangala' }]);
  const start = call.startCall({ lang: 'en' });
  await call.handleTurn(start.callId, 'brake noise on my Innova in Koramangala');
  const moved = await call.handleTurn(start.callId, 'tomorrow evening');
  assert.equal(moved.agent.offer.slot, 'tomorrow, 5 to 7 pm');
  const requests = fakeClaude([{ ...blank, yes_no: 'yes' }]);
  const booked = await call.handleTurn(start.callId, 'that works for me'); // the rules are unsure, so Claude answers
  assert.equal(requests.length, 1, 'Claude was asked');
  assert.ok(isBooked(booked), 'booked, then anything else?');
  assert.equal(booked.agent.booking.slot, 'tomorrow, 5 to 7 pm');
});

test('Claude is skipped when the rules are already sure (faster turns)', async () => {
  const requests = fakeClaude([{ ...blank, job_codes: ['AC-SVC'], confidence: 'high' }]);
  const start = call.startCall({ lang: 'en' });
  await call.handleTurn(start.callId, 'my AC is not cooling');
  assert.equal(requests.length, 1, 'the problem goes to Claude');
  const car = await call.handleTurn(start.callId, 'Swift');
  assert.equal(requests.length, 1, 'a known car does not');
  assert.equal(car.agent.car.name, 'Maruti Swift');
  await call.handleTurn(start.callId, 'Koramangala');
  const booked = await call.handleTurn(start.callId, 'yes');
  assert.equal(requests.length, 1, 'a clear yes does not');
  assert.ok(isBooked(booked), 'booked, then anything else?');
});

test('Text is trimmed at a word, never in the middle of one', () => {
  const s = brain.sanitize({ ...blank, likely_causes: 'fuel supply, idle control, loose battery or wiring connection, or an engine sensor fault' });
  assert.ok(s.likelyCauses.length <= 80);
  assert.match(s.likelyCauses, /\w$/);
  assert.ok('fuel supply, idle control, loose battery or wiring connection, or an engine sensor fault'.split(' ').some((w) => s.likelyCauses.endsWith(w.replace(/,$/, ''))));
});

test('The reply is checked: unknown codes dropped, prices never spoken', () => {
  const s = brain.sanitize({ ...blank, job_codes: ['BRK-SVC', 'MADE-UP'], follow_up_question: 'It will cost ₹500, okay?', choice: 'option_2' });
  assert.deepEqual(s.jobCodes, ['BRK-SVC']);
  assert.equal(s.followUp, null);
  assert.equal(s.choice, 'option_2');
  assert.equal(brain.sanitize({ ...blank, language: 'fr' }).language, null);
});

test('Claude copying back what we know does not change the quote or skip a "say that again"', async () => {
  // Found by `npm run sweep`: Claude echoed the area ("Anna Nagar, Chennai" then) with a time request, and
  // the AC job with a repeat request, which re-quoted for "today" and skipped the question.
  fakeClaude([
    { ...blank, language: 'ta', job_codes: ['AC-SVC'], confidence: 'medium', follow_up_question: 'காற்று வருதா, ஆனா குளிர்ச்சி இல்லையா?', problem_summary: 'AC not working.' },
    { ...blank, language: 'ta', repeat: true, job_codes: ['AC-SVC'], confidence: 'high', problem_summary: 'AC not working.', intent: 'answer' },
  ]);
  const r = call.startCall({ lang: 'ta' });
  const asked = await call.handleTurn(r.callId, 'ஏசி வேலை செய்யல');
  const again = await call.handleTurn(r.callId, 'மறுபடியும் சொல்லுங்க');
  assert.equal(again.agent.step, 'problem');
  assert.equal(again.say, asked.say, 'the follow-up question is said again');

  fakeClaude([
    { ...blank, language: 'ta', job_codes: ['AC-SVC'], confidence: 'high', problem_summary: 'AC not working.', intent: 'answer' },
    { ...blank, language: 'ta', job_codes: ['AC-SVC'], confidence: 'high', car: 'Maruti Swift', area: 'Koramangala, Bangalore', intent: 'other_time', time_day: 1, time_part: 'evening' },
  ]);
  const c = call.startCall({ lang: 'ta' });
  await call.handleTurn(c.callId, 'என் கார் ஏசி வேலை செய்யல');
  await call.handleTurn(c.callId, 'ஸ்விஃப்ட்');
  const quoted = await call.handleTurn(c.callId, 'கோரமங்கலா');
  assert.equal(quoted.agent.step, 'choose');
  const later = await call.handleTurn(c.callId, 'நாளைக்கு சாயங்காலம் வர முடியுமா?');
  assert.match(later.say, /நாளை/, 'offers tomorrow');
  assert.doesNotMatch(later.say, /மாத்திட்டேன்/, 'not treated as a new place');
});
