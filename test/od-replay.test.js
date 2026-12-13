'use strict';

// The replay set (contracts/ondemand.md section 12): save recorded calls, rerun
// them through the current on-demand agent (text only, rules only here: tests
// never call Claude), and compare booked, service, option and outcome.

const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers');
const config = require('../server/config');
const { start, server } = require('../server/index');
const events = require('../server/ondemand/events');
const store = require('../server/ondemand/store');
const replay = require('../server/ondemand/replay');
const SAMPLES = require('../contracts/fixtures/ondemand/call-summaries.json');

const STAFF = { 'x-staff-pass': 'test-pass' };

let base;
test.before(async () => {
  config.odDevTools = true;
  const s = await start(0);
  base = `http://127.0.0.1:${s.address().port}`;
});
test.after(() => server.close());

const fresh = () => store.useDatabase(':memory:');
const summariesSaved = () => store.db().prepare("SELECT COUNT(*) AS n FROM od_events WHERE type = 'call.summary'").get().n;

/** A real booking call, as the agent records it: a wash, option 2 by voice, paid. */
function washCall(over = {}) {
  return {
    callId: 'c-wash-1',
    jobId: 'j-not-here',
    service: 'wash',
    lang: 'en',
    kind: 'booking',
    startedAt: new Date(Date.now() - 120_000).toISOString(),
    endedAt: new Date(Date.now() - 60_000).toISOString(),
    seconds: 60,
    outcome: 'paid',
    turns: { caller: 3, rules: 3, claude: 0, unclear: 0 },
    handover: null,
    missed: [],
    transcript: [
      { who: 'agent', text: 'Hello, this is CarFix. For your Swift, do you need a car wash, breakdown help, or a new battery?', lane: null },
      { who: 'caller', text: 'A wash please', lane: 'rules' },
      { who: 'agent', text: 'Do you want the wash now, or later today?', lane: null },
      { who: 'caller', text: 'Right now', lane: 'rules' },
      { who: 'agent', text: 'Foam wash ₹299 ...', lane: null },
      { who: 'caller', text: 'The second one', lane: 'rules' },
      { who: 'agent', text: 'Inside and outside, ₹499. Tap Pay on your screen when you are ready.', lane: null },
      { who: 'agent', text: 'Booked.', lane: null },
    ],
    ...over,
  };
}

async function req(method, path, body, headers = STAFF) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
}

test('save a real call: the caller lines, how it started, what happened', () => {
  fresh();
  events.publish({ type: 'call.summary', jobId: 'j-not-here', data: washCall() });
  const r = replay.add({ opId: 'op-1', callIds: ['c-wash-1'], by: 'Asha' });
  assert.equal(r.ok, true);
  assert.equal(r.set.length, 1);
  const c = r.set[0];
  assert.equal(c.callId, 'c-wash-1');
  assert.equal(c.by, 'Asha');
  assert.deepEqual(c.lines.map((l) => l.text), ['A wash please', 'Right now', 'The second one']);
  // The service and the time were asked in the call, so the replay starts without them.
  assert.equal(c.start.state, 'draft');
  assert.equal(c.start.service, null);
  assert.equal(c.start.details.when, undefined);
  assert.deepEqual(c.expect, { booked: true, service: 'wash', option: null, outcome: 'paid' });
  assert.deepEqual(replay.list().map((x) => x.callId), ['c-wash-1']);
  // Unknown call, no opId.
  assert.equal(replay.add({ opId: 'op-2', callIds: ['nope'] }).error, 'not_found');
  assert.equal(replay.add({ callIds: ['c-wash-1'] }).error, 'invalid');
  // Remove.
  assert.deepEqual(replay.remove('c-wash-1'), { ok: true, set: [] });
  assert.equal(replay.remove('c-wash-1').error, 'not_found');
});

test('run, rules only: the current agent books the same wash, option 2 -> pass; nothing reaches learning', async () => {
  fresh();
  events.publish({ type: 'call.summary', jobId: 'j-not-here', data: washCall() });
  replay.add({ opId: 'op-3', callIds: ['c-wash-1'] });
  // Expect option 2 (as the job would have said).
  const c = replay.list()[0];
  store.db().prepare('UPDATE od_replay_set SET data = ? WHERE call_id = ?').run(JSON.stringify({ ...c, expect: { ...c.expect, option: { index: 2, id: 'wash-full', title: 'Inside + outside' } } }), c.callId);
  const before = summariesSaved();
  const r = await replay.run({ opId: 'run-1', by: 'Asha' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const run = r.run;
  assert.equal(run.claude, false);
  assert.equal(run.total, 1);
  assert.equal(run.passed, 1, JSON.stringify(run.results[0], null, 1));
  assert.match(run.promptVersion, /^[0-9a-f]{8}$/);
  assert.ok(run.ms < 5000);
  const res = run.results[0];
  assert.deepEqual(res.diffs, []);
  assert.equal(res.got.booked, true);
  assert.equal(res.got.option.index, 2);
  assert.ok(res.transcript.some((t) => t.who === 'agent' && /Tap Pay/.test(t.text)));
  // The replay published no call summary and no job event.
  assert.equal(summariesSaved(), before);
  assert.equal(store.db().prepare("SELECT COUNT(*) AS n FROM od_events WHERE job_id LIKE 'replay-%'").get().n, 0);
  // A repeated opId gives the same run back.
  const again = await replay.run({ opId: 'run-1' });
  assert.equal(again.run.runId, run.runId);
  assert.deepEqual(replay.latestRun(), { runId: run.runId, at: run.at, promptVersion: run.promptVersion, passed: 1, total: 1 });
});

test('a changed expectation fails with a readable diff', async () => {
  fresh();
  events.publish({ type: 'call.summary', jobId: 'j-not-here', data: washCall() });
  replay.add({ opId: 'op-4', callIds: ['c-wash-1'] });
  const c = replay.list()[0];
  const expect = { booked: true, service: 'battery', option: { index: 1, id: null, title: 'Outside foam wash' }, outcome: 'paid' };
  store.db().prepare('UPDATE od_replay_set SET data = ? WHERE call_id = ?').run(JSON.stringify({ ...c, expect }), c.callId);
  const r = await replay.run({ opId: 'run-2' });
  assert.equal(r.run.passed, 0);
  assert.deepEqual(r.run.results[0].diffs, ['Service was battery, now wash', 'Picked option 2, expected 1']);
  assert.equal(r.run.results[0].pass, false);
  // The words for the rest.
  assert.deepEqual(replay.compare({ booked: true, service: 'wash', option: null, outcome: 'paid' }, { booked: false, service: 'wash', option: null, outcome: 'handover' }), [
    'Booked before, not now',
    'Ended paid before, now handover',
  ]);
  assert.equal(replay.latestRun().passed, 0);
});

test('no runs yet: latestRun() is null; an empty set cannot run', async () => {
  fresh();
  assert.equal(replay.latestRun(), null);
  const r = await replay.run({ opId: 'run-empty' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'empty');
});

test('routes: desk staff only; save the sample calls, run them, remove one', async () => {
  fresh();
  for (const [method, path] of [
    ['GET', '/api/od/desk/replay'],
    ['POST', '/api/od/desk/replay/set'],
    ['DELETE', '/api/od/desk/replay/set/x'],
    ['POST', '/api/od/desk/replay/run'],
  ]) {
    const res = await req(method, path, method === 'GET' || method === 'DELETE' ? undefined : { opId: 'z' }, {});
    assert.equal(res.status, 401, `${method} ${path}`);
  }
  assert.equal(replay.list().length, 0);

  const empty = await req('GET', '/api/od/desk/replay');
  assert.deepEqual(empty.body, { ok: true, set: [], runs: [] });

  // Dev tools on, no real calls: sample call ids can be saved.
  const ids = SAMPLES.summaries.map((s) => s.callId);
  const saved = await req('POST', '/api/od/desk/replay/set', { opId: 'rs-1', callIds: ids });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.set.length, ids.length);
  assert.ok(saved.body.set.every((c) => c.sample === true && Array.isArray(c.lines) && c.expect));

  const t0 = Date.now();
  const ran = await req('POST', '/api/od/desk/replay/run', { opId: 'rr-1' });
  const took = Date.now() - t0;
  assert.equal(ran.status, 200, JSON.stringify(ran.body));
  const run = ran.body.run;
  assert.equal(run.total, ids.length);
  assert.equal(run.passed, run.total, JSON.stringify(run.results.filter((x) => !x.pass).map((x) => [x.callId, x.diffs])));
  assert.ok(took < 10_000, `took ${took} ms`);

  const listed = await req('GET', '/api/od/desk/replay');
  assert.equal(listed.body.runs.length, 1);
  assert.equal(listed.body.runs[0].runId, run.runId);

  const removed = await req('DELETE', `/api/od/desk/replay/set/${encodeURIComponent(ids[0])}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.set.length, ids.length - 1);
  assert.equal((await req('DELETE', '/api/od/desk/replay/set/nope')).status, 404);
  assert.equal((await req('POST', '/api/od/desk/replay/set', { opId: 'rs-2', callIds: ['nope'] })).status, 404);
  assert.equal((await req('POST', '/api/od/desk/replay/set', { callIds: ids })).status, 400);
});
