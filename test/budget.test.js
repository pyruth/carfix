'use strict';

// Limits for a public demo link: no network, no cost.
const test = require('node:test');
const assert = require('node:assert/strict');
const { call } = require('./helpers');
const config = require('../server/config');
const budget = require('../server/budget');
const brain = require('../server/brain');
const Anthropic = require('@anthropic-ai/sdk');

test.beforeEach(() => {
  config.claudeEnabled = true;
  config.sarvamEnabled = true;
  config.dailyAiCallLimit = 2;
  budget.reset();
});
test.afterEach(() => {
  config.claudeEnabled = false;
  config.sarvamEnabled = false;
  config.dailyAiCallLimit = 30;
  budget.reset();
});

test('After the daily limit, calls use the free voice and say why', () => {
  const a = call.startCall({ lang: 'en' });
  const b = call.startCall({ lang: 'en' });
  const c = call.startCall({ lang: 'en' });
  assert.equal(a.speech, 'sarvam');
  assert.equal(b.speech, 'sarvam');
  assert.equal(c.speech, 'browser');
  assert.equal(c.voiceNotice, 'daily_limit');
  assert.equal(budget.status().callsLeft, 0);
  assert.equal(budget.status().voice, 'daily_limit');
});

test('One visitor cannot use up everyone\'s calls for the day', () => {
  config.dailyAiCallLimit = 30;
  config.dailyAiCallsPerVisitor = 2;
  const first = call.startCall({ lang: 'en', visitor: '1.2.3.4' });
  call.startCall({ lang: 'en', visitor: '1.2.3.4' });
  const third = call.startCall({ lang: 'en', visitor: '1.2.3.4' });
  const someoneElse = call.startCall({ lang: 'en', visitor: '5.6.7.8' });
  config.dailyAiCallsPerVisitor = 5;
  assert.equal(first.speech, 'sarvam');
  assert.equal(third.speech, 'browser');
  assert.equal(third.voiceNotice, 'visitor_limit');
  assert.equal(someoneElse.speech, 'sarvam');
});

test('When Sarvam credit is used up, new calls switch to the browser voice', () => {
  budget.markSarvamUsedUp();
  const r = call.startCall({ lang: 'en' });
  assert.equal(r.speech, 'browser');
  assert.equal(r.voiceNotice, 'credits_used');
  assert.equal(budget.status().voice, 'used_up');
});

test('A call can be moved to the browser voice mid-call (2 minutes of listening used)', async () => {
  const r = call.startCall({ lang: 'en' });
  call.useBrowserVoice(call.getCall(r.callId), 'call_limit');
  const next = await call.handleTurn(r.callId, 'AC not cooling');
  assert.equal(next.speech, 'browser');
  assert.equal(next.voiceNotice, 'call_limit');
  assert.equal(next.speechParts, 0);
  assert.equal(call.MAX_LISTEN_SEC, 120);
});

test('When Claude says the credit or spend limit is used up, it is not asked again today', async () => {
  let asked = 0;
  brain.setClient({
    beta: {
      messages: {
        create: async () => {
          asked += 1;
          throw new Anthropic.BadRequestError(400, { error: { message: 'Your credit balance is too low to access the Anthropic API.' } }, 'Your credit balance is too low', new Headers());
        },
      },
    },
  });
  const r = call.startCall({ lang: 'en' });
  const first = await call.handleTurn(r.callId, 'AC not cooling');
  assert.equal(first.agent.job.code, 'AC-SVC', 'the rules carried the turn');
  assert.equal(budget.status().brain, 'used_up');
  const r2 = call.startCall({ lang: 'en' });
  await call.handleTurn(r2.callId, 'my car keeps switching off');
  assert.equal(asked, 1, 'Claude was not asked again');
});

test('A call ends after 20 turns, handed to the team', async () => {
  config.claudeEnabled = false;
  const r = call.startCall({ lang: 'en' });
  let last;
  for (let i = 0; i < 21; i++) last = await call.handleTurn(r.callId, i % 2 ? 'Swift' : 'need a car wash');
  assert.ok(last.ended);
});
