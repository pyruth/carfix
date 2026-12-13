'use strict';

// The desk's Voice AI page, server side: per-call usage, cost, delays, booked and
// prompt version on every call summary, and GET /api/od/desk/overview.

const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers');
const config = require('../server/config');
const { start, server } = require('../server/index');
const events = require('../server/ondemand/events');
const store = require('../server/ondemand/store');
const learning = require('../server/ondemand/learning');
const costs = require('../server/costs');
const prompts = require('../server/ondemand/agent-prompts');
const { createCallSummary } = require('../server/ondemand/call-summary');
const SAMPLES = require('../contracts/fixtures/ondemand/call-summaries.json');

const STAFF = { 'x-staff-pass': 'test-pass' };
const NOW = Date.parse('2026-12-13T08:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

let base;
test.before(async () => {
  config.odDevTools = true;
  const s = await start(0);
  base = `http://127.0.0.1:${s.address().port}`;
});
test.after(() => server.close());

const fresh = () => store.useDatabase(':memory:');
async function get(path, headers = STAFF) {
  const res = await fetch(base + path, { headers });
  return { status: res.status, body: await res.json() };
}

let n = 0;
function summary(over = {}) {
  n += 1;
  return {
    callId: `v-${n}`,
    jobId: `vj-${n}`,
    service: 'wash',
    lang: 'en',
    kind: 'booking',
    startedAt: iso(NOW - 10 * 60_000),
    endedAt: iso(NOW - 9 * 60_000),
    seconds: 60,
    outcome: 'paid',
    turns: { caller: 1, rules: 1, claude: 0, unclear: 0 },
    firstWordMs: { median: 800, p95: 1200 },
    missed: [],
    transcript: [],
    ...over,
  };
}

/* ---------- the call summary ---------- */

test('call summary: Claude tokens, paid speech, cost priced with the reader model, per-turn delays with lanes, booked, prompt version', async () => {
  let published = null;
  const sum = createCallSummary({ callId: 'c1', jobId: 'j1', lang: 'en', model: 'claude-haiku-5-5', promptVersion: 'abcd1234', publish: (e) => (published = e) });
  sum.caller('a wash please', { lane: 'rules' });
  sum.timing({ turnSeq: 1, spans: { endpointMs: 400, conductorMs: 20, firstAudioMs: 500, deliveryMs: 150, totalMs: 1050 } });
  sum.claude({ input_tokens: 300, cache_read_input_tokens: 1200, cache_creation_input_tokens: 0, output_tokens: 40 }, 'claude-haiku-5-5');
  sum.claude({ input_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 1200, output_tokens: 30 });
  sum.caller('the middle one, I think', { lane: 'claude' });
  sum.timing({ turnSeq: 2, spans: { endpointMs: 500, conductorMs: 900, firstAudioMs: 1300, deliveryMs: 200, totalMs: 2000 } });
  sum.caller('hmm', { lane: null });
  sum.timing({ turnSeq: 3, spans: { endpointMs: 450, conductorMs: 1500, firstAudioMs: 1900, deliveryMs: 150, totalMs: 2500 } });
  sum.usage({ listenSec: 42.5, spoken: { 'bulbul:v4-flash': 600 } });
  sum.usage({ spoken: { 'bulbul:v4-flash': 400, 'bulbul:v3': 100 } });
  const s = await sum.finish({ outcome: 'paid' });

  assert.equal(published.type, 'call.summary');
  assert.equal(s.promptVersion, 'abcd1234');
  assert.equal(s.booked, true);
  assert.deepEqual(s.usage, {
    claude: { model: 'claude-haiku-5-5', calls: 2, input: 500, cacheRead: 1200, cacheWrite: 1200, output: 70 },
    listenSec: 42.5,
    spoken: { 'bulbul:v4-flash': 1000, 'bulbul:v3': 100 },
  });
  const want = costs.callCost(s.usage, { model: 'claude-haiku-5-5' });
  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  const H = costs.CLAUDE_PRICES['claude-haiku-5-5'];
  const inr = (tokens, perM) => r4((tokens * perM * costs.USD_INR) / 1e6);
  assert.deepEqual(s.cost, {
    claude: r4(want.claude),
    claudeParts: { input: inr(500, H.input), cacheRead: inr(1200, H.cacheRead), cacheWrite: inr(1200, H.cacheWrite), output: inr(70, H.output) },
    listening: r4(want.listening),
    speaking: r4(want.speaking),
    total: r4(want.total),
  });
  assert.equal(s.cost.speaking, 2.3, '1,000 letters on v4-flash at ₹2 plus 100 on v3 at ₹3');
  assert.equal(s.cost.claude, r4(costs.claudeUsd(s.usage.claude, costs.CLAUDE_PRICES['claude-haiku-5-5']) * costs.USD_INR), 'priced as Haiku, not the voice lane model');
  assert.deepEqual(s.delays.turns.map((t) => [t.turnSeq, t.lane, t.totalMs]), [[1, 'rules', 1050], [2, 'claude', 2000], [3, null, 2500]]);
  assert.equal(s.delays.medianMs, 2000);
  assert.equal(s.delays.p90Ms, 2500);

  const lost = await createCallSummary({ callId: 'c2', publish: () => {} }).finish({ outcome: 'hung_up' });
  assert.equal(lost.booked, false);
  assert.deepEqual(lost.cost, { claude: 0, claudeParts: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, listening: 0, speaking: 0, total: 0 }, 'browser speech, no Claude: nothing paid');
  assert.deepEqual(lost.delays, { turns: [], medianMs: null, p90Ms: null });
});

test('the on-demand agent: the session\'s onUsage and the prompt version reach the summary; handover.reason stays', async () => {
  const { createAgent } = require('../server/ondemand/agent');
  const a = createAgent({ callId: 'ag-1', session: { lang: 'en' }, emit: () => {}, reader: null, publish: () => {} });
  a.onUsage({ listenSec: 12.3, spoken: { 'bulbul:v4-flash': 500 } });
  const s = await a.end('hangup');
  assert.deepEqual([s.usage.listenSec, s.usage.spoken], [12.3, { 'bulbul:v4-flash': 500 }]);
  assert.equal(s.cost.speaking, 1);
  assert.equal(s.promptVersion, prompts.PROMPT_VERSION);
  assert.equal(s.booked, false);
  const h = createCallSummary({ callId: 'h1', publish: () => {} });
  h.set({ handover: { reason: 'asked' } });
  assert.deepEqual((await h.finish({ outcome: 'handover' })).handover, { reason: 'asked' });
});

test('costs.callCost prices Claude with the model asked for', () => {
  const usage = { claude: { input: 1e6, output: 0 } };
  assert.equal(Math.round(costs.callCost(usage, { model: 'claude-haiku-5-5' }).claude * 100) / 100, Math.round(0.1 * costs.USD_INR * 100) / 100);
  assert.equal(Math.round(costs.callCost(usage, { model: 'claude-sonnet-5-5' }).claude), 2 * costs.USD_INR);
});

test('the reader reports each response usage and model; PROMPT_VERSION is 8 hex characters', async () => {
  assert.match(prompts.PROMPT_VERSION, /^[0-9a-f]{8}$/);
  const client = {
    messages: {
      create: async () => ({
        model: 'claude-haiku-5-5',
        stop_reason: 'end_turn',
        usage: { input_tokens: 210, cache_read_input_tokens: 1100, cache_creation_input_tokens: 0, output_tokens: 33 },
        content: [{ type: 'text', text: JSON.stringify({ intent: 'yes', option: null, kind: null, en: 'yes' }) }],
      }),
    },
  };
  const reader = prompts.createReader({ client });
  const seen = [];
  const out = await reader.read({ text: 'haan', lang: 'hi', stage: 'yes_no' }, { onUsage: (u, m) => seen.push([u.input_tokens, m]) });
  assert.equal(out.intent, 'yes');
  assert.deepEqual(seen, [[210, 'claude-haiku-5-5']]);
  assert.ok(await reader.read({ text: 'haan', lang: 'hi', stage: 'yes_no' }), 'onUsage is optional');
});

/* ---------- the overview ---------- */

test('overview over HTTP: staff only, the samples while nothing is real, the contract shape', async () => {
  fresh();
  assert.equal((await fetch(`${base}/api/od/desk/overview`)).status, 401);
  const r = await get('/api/od/desk/overview?range=all');
  assert.equal(r.status, 200);
  const o = r.body;
  assert.equal(o.ok, true);
  assert.equal(o.range, 'all');
  assert.equal(o.sample, true);
  assert.equal(o.calls, SAMPLES.summaries.length);
  assert.equal(o.booked, SAMPLES.summaries.filter((s) => s.outcome === 'paid').length);
  for (const k of ['bookingRate', 'costTotal', 'costPerCall', 'costPerBooking', 'handoverRate', 'fallbackRate']) assert.equal(typeof o[k], 'number', k);
  assert.deepEqual(Object.keys(o.costSplit), ['claude', 'listening', 'speaking']);
  assert.ok(o.delay.medianMs >= 900 && o.delay.p90Ms <= 3500 && o.delay.p90Ms >= o.delay.medianMs);
  assert.equal(o.byPrompt.length, 2, 'two prompt versions in the samples');
  assert.ok(Date.parse(o.byPrompt[0].firstAt) > Date.parse(o.byPrompt[1].firstAt), 'newest prompt first');
  assert.ok(o.fixNext.length > 0 && o.fixNext.length <= 3);
  for (const f of o.fixNext) assert.deepEqual(Object.keys(f).filter((k) => k !== 'key').sort(), ['calls', 'costTotal', 'exampleCallId', 'reason']);
  assert.ok('replay' in o);
  for (const s of SAMPLES.summaries) {
    assert.ok(s.cost.total >= 0.3 && s.cost.total <= 4, `${s.callId} costs about a rupee`);
    assert.equal(s.booked, s.outcome === 'paid', s.callId);
  }
  const calls = await get('/api/od/desk/calls?range=all');
  for (const k of ['booked', 'costTotal', 'medianMs', 'p90Ms', 'promptVersion']) assert.ok(k in calls.body.calls[0], `calls rows have ${k}`);
  const one = await get('/api/od/desk/calls/call-od-sample-2');
  for (const k of ['usage', 'cost', 'delays']) assert.ok(one.body.call[k], `one call has ${k}`);
  assert.deepEqual(Object.keys(one.body.call.cost.claudeParts), ['input', 'cacheRead', 'cacheWrite', 'output']);
  const handed = calls.body.calls.find((c) => c.callId === 'call-od-sample-7');
  assert.equal(handed.handover.reason, 'out_of_scope', 'the calls table reads handover.reason');
});

test('overview from real summaries: rates, costs, groups, prompts and what to fix next', () => {
  fresh();
  const cost = (total) => ({ claude: 0.01, listening: total / 2, speaking: total / 2 - 0.01, total });
  const delays = (ms) => ({ turns: ms.map((totalMs, i) => ({ turnSeq: i + 1, lane: 'rules', totalMs })), medianMs: ms[0], p90Ms: ms[ms.length - 1] });
  const list = [
    summary({ promptVersion: 'old00001', startedAt: iso(NOW - 50 * 60_000), outcome: 'paid', booked: true, cost: cost(1), delays: delays([1000, 1200]) }),
    summary({ promptVersion: 'old00001', startedAt: iso(NOW - 40 * 60_000), outcome: 'dropped', cost: cost(2), delays: delays([3000]), turns: { caller: 1, rules: 0, claude: 0, unclear: 1 } }),
    summary({ promptVersion: 'new00002', startedAt: iso(NOW - 20 * 60_000), lang: 'hi', service: 'battery', outcome: 'paid', booked: true, cost: cost(3), delays: delays([1400]) }),
    summary({ promptVersion: 'new00002', startedAt: iso(NOW - 10 * 60_000), lang: 'hi', service: null, outcome: 'handover', handover: { reason: 'asked' }, fallbackReplies: 1, cost: cost(2), delays: delays([2000]), turns: { caller: 1, rules: 0, claude: 0, unclear: 1 } }),
    summary({ promptVersion: 'new00002', kind: 'status', outcome: 'status_given', cost: cost(0.5), delays: delays([900]) }),
  ];
  for (const s of list) events.publish({ type: 'call.summary', jobId: s.jobId, data: s });
  const o = learning.overview({ range: 'today', now: NOW });
  assert.equal(o.sample, false);
  assert.equal(o.calls, 5);
  assert.equal(o.booked, 2);
  assert.equal(o.bookingCalls, 4);
  assert.equal(o.bookingRate, 0.5, 'booked over booking calls (the status call does not count)');
  assert.equal(o.costTotal, 8.5);
  assert.equal(o.costPerCall, 1.7);
  assert.equal(o.costPerBooking, 4.25);
  assert.equal(o.costSplit.claude, 0.05);
  assert.deepEqual(o.delay, { medianMs: 1200, p90Ms: 3000 }, 'over every turn of every call');
  assert.equal(o.handoverRate, 0.2);
  assert.equal(o.fallbackRate, 0.2);
  assert.deepEqual(o.byService.map((r) => [r.key, r.calls, r.booked]), [['wash', 3, 1], ['battery', 1, 1], ['unknown', 1, 0]]);
  assert.deepEqual(o.byLang.map((r) => [r.key, r.calls, r.bookingRate, r.medianMs]), [['en', 3, 0.5, 1000], ['hi', 2, 0.5, 1400]]);
  assert.deepEqual(o.byPrompt.map((p) => [p.version, p.calls, p.booked, p.bookingRate, p.costPerCall]), [['new00002', 3, 1, 0.5, 1.8333], ['old00001', 2, 1, 0.5, 1.5]]);
  assert.equal(o.fixNext[0].key, 'unclear');
  assert.deepEqual([o.fixNext[0].calls, o.fixNext[0].costTotal, o.fixNext[0].exampleCallId], [2, 4, list[3].callId], 'newest example');
  assert.equal(o.replay === null || typeof o.replay === 'object' || typeof o.replay.then === 'function', true);

  const empty = (fresh(), config.odDevTools = false, learning.overview({ range: 'today', now: NOW }));
  config.odDevTools = true;
  assert.equal(empty.calls, 0);
  assert.equal(empty.bookingRate, null);
  assert.equal(empty.costPerCall, null);
  assert.equal(empty.costPerBooking, null);
  assert.deepEqual(empty.delay, { medianMs: null, p90Ms: null });
  assert.deepEqual(empty.fixNext, []);
});

test('older summaries without the new fields: booked from the outcome, no cost, delay from first words', () => {
  fresh();
  const s = summary({ firstWordMs: { median: 900, p95: 2100 } });
  events.publish({ type: 'call.summary', jobId: s.jobId, data: s });
  const row = learning.list({ range: 'all' }).calls[0];
  assert.deepEqual([row.booked, row.costTotal, row.medianMs, row.p90Ms, row.promptVersion], [true, 0, 900, 2100, null]);
});
