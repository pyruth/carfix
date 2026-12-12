'use strict';

// Two speed switches, both off by default:
//  - CARFIX_FAST_RULES: a turn the rules understand fully does not wait for Claude;
//  - CARFIX_CLAUDE_MODEL=claude-haiku-5-5: the request carries only what Haiku accepts.
const test = require('node:test');
const assert = require('node:assert/strict');
const { call } = require('./helpers');
const config = require('../server/config');
const brain = require('../server/brain');

const blank = {
  language: 'en', emergency: false, complaint: false, wants_human: false, repeat: false, job_codes: [],
  confidence: 'low', follow_up_question: null, likely_causes: null, problem_summary: null, car: null,
  area: null, choice: null, yes_no: null, handoff_note: null,
};

/** A stand-in Claude that counts requests and answers with a brake job. */
function fakeClaude() {
  const requests = [];
  brain.setClient({
    beta: {
      messages: {
        create: async (params) => {
          requests.push(params);
          return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ ...blank, job_codes: ['BRK-SVC'], confidence: 'high' }) }] };
        },
      },
    },
  });
  return requests;
}

const saved = {};
test.beforeEach(() => {
  Object.assign(saved, { enabled: config.claudeEnabled, key: config.anthropicKey, fast: config.fastRules, model: config.claudeModel });
  config.claudeEnabled = true;
  config.anthropicKey = 'test-key';
});
test.afterEach(() => {
  config.claudeEnabled = saved.enabled;
  config.anthropicKey = saved.key;
  config.fastRules = saved.fast;
  config.claudeModel = saved.model;
  brain.setClient(null);
});

/** Say one line at the start of a call; return the reply and how many times Claude was asked. */
async function firstTurn(line) {
  const requests = fakeClaude();
  const start = call.startCall({ lang: 'en' });
  assert.equal(call.getCall(start.callId).useClaude, true, 'this call would ask Claude');
  const r = await call.handleTurn(start.callId, line);
  return { r, asked: requests.length };
}

test('Both switches are off unless set', () => {
  // Read the defaults in a fresh process with both variables blank (a .env file cannot set them then).
  const read = (env) =>
    JSON.parse(require('node:child_process').execFileSync(process.execPath, ['-e', 'const c=require("./server/config");console.log(JSON.stringify({fast:c.fastRules,model:c.claudeModel}))'], {
      cwd: require('node:path').join(__dirname, '..'),
      env: { ...process.env, CARFIX_FAST_RULES: '', CARFIX_CLAUDE_MODEL: '', ...env },
    }));
  assert.deepEqual(read({}), { fast: false, model: 'claude-opus-5-5' });
  assert.deepEqual(read({ CARFIX_FAST_RULES: 'true', CARFIX_CLAUDE_MODEL: 'claude-haiku-5-5' }), { fast: true, model: 'claude-haiku-5-5' });
});

test('Fast rules on: a clear repair skips Claude and still moves to the car question', async () => {
  config.fastRules = true;
  for (const line of ['my brakes are squeaking', 'My brakes are making a squeaking noise.', 'my Swift brakes are squeaking']) {
    const { r, asked } = await firstTurn(line);
    assert.equal(asked, 0, line);
    assert.deepEqual(r.agent.job.codes, ['BRK-SVC'], line);
    assert.equal(r.agent.understoodBy, 'rules', line);
  }
  const { r } = await firstTurn('my brakes are squeaking');
  assert.equal(r.agent.step, 'car');
  assert.match(r.say, /Which car/);
});

test('Fast rules on: Claude is still asked when the sentence carries more, or nothing clear', async () => {
  config.fastRules = true;
  for (const line of [
    'something is wrong with my car', // the rules found nothing
    'my car keeps switching off at signals', // a check-up job: Claude may ask a follow-up question
    'my brakes are squeaking, how much will it cost?', // a job and a question
    'my brakes are squeaking and the AC is not cooling', // two problems
    'wash vendaam, my brakes are squeaking', // a job turned down
    'so yesterday I was driving to office and on the way back home the brakes started squeaking really badly', // a long story
  ]) {
    const { asked } = await firstTurn(line);
    assert.equal(asked, 1, line);
  }
});

test('Fast rules on: safety is unchanged, and danger never waits for Claude', async () => {
  config.fastRules = true;
  for (const [line, reason] of [['my car is on fire', 'emergency'], ['my brakes failed', 'emergency'], ['your mechanic never showed up', 'complaint'], ['let me talk to a real person', 'caller_asked']]) {
    const { r, asked } = await firstTurn(line);
    assert.equal(r.agent.handoffReason, reason, line);
    assert.equal(asked, 0, line);
  }
});

test('Fast rules off (the default): a clear repair still asks Claude, as before', async () => {
  config.fastRules = false;
  const { asked } = await firstTurn('my brakes are squeaking');
  assert.equal(asked, 1);
});

const TURN = { text: 'my brakes are squeaking', step: 'problem', transcript: [], known: {}, followUpsLeft: 2 };

test('The default model (Opus 5.5) gets the same request as before', () => {
  const r = brain.buildRequest(TURN, 'claude-opus-5-5');
  assert.deepEqual(r.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(r.fallbacks, 'default');
  assert.equal(r.output_config.effort, config.claudeEffort);
  assert.equal(r.output_config.format.type, 'json_schema');
  assert.equal(r.thinking, undefined, 'thinking cannot be turned off on Opus 5.5');
  assert.deepEqual(Object.keys(r).sort(), ['betas', 'fallbacks', 'max_tokens', 'messages', 'model', 'output_config', 'system']);
});

test('Claude Haiku 5.5: thinking off at effort low, and no fallback beta (Haiku rejects it)', () => {
  const r = brain.buildRequest(TURN, 'claude-haiku-5-5');
  assert.deepEqual(r.thinking, { type: 'disabled' });
  assert.equal(r.output_config.effort, 'low');
  assert.equal(r.betas, undefined);
  assert.equal(r.fallbacks, undefined);
  assert.equal(r.output_config.format.type, 'json_schema');
  assert.equal(r.system[0].cache_control.type, 'ephemeral');
});

test('A model without the server-side fallback gets the effort but not the beta', () => {
  const r = brain.buildRequest(TURN, 'claude-opus-4-8');
  assert.equal(r.betas, undefined);
  assert.equal(r.fallbacks, undefined);
  assert.equal(r.thinking, undefined);
  assert.equal(r.output_config.effort, config.claudeEffort);
});

test('CARFIX_CLAUDE_MODEL=claude-haiku-5-5 sends the Haiku request on a live turn', async () => {
  config.claudeModel = 'claude-haiku-5-5';
  const requests = fakeClaude();
  const out = await brain.understand(TURN);
  assert.deepEqual(out.jobCodes, ['BRK-SVC']);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, 'claude-haiku-5-5');
  assert.deepEqual(requests[0].thinking, { type: 'disabled' });
  assert.equal(requests[0].betas, undefined);
});
