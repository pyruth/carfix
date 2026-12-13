'use strict';

// W6: the desk's on-demand jobs and voice learning (contracts/ondemand.md
// sections 6, 10 and 11): points, worst calls, missed words, numbers, lessons,
// the export, and every desk route behind the staff sign-in.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
require('./helpers');
const config = require('../server/config');
const { start, server } = require('../server/index');
const events = require('../server/ondemand/events');
const store = require('../server/ondemand/store');
const fixtures = require('../server/ondemand/fixtures');
const learning = require('../server/ondemand/learning');
const SAMPLES = require('../contracts/fixtures/ondemand/call-summaries.json');

const STAFF = { 'x-staff-pass': 'test-pass' };
// 13 Dec 2026, 1:30 pm in Bengaluru: "today" starts at 18:30 UTC the day before.
const NOW = Date.parse('2026-12-13T08:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

let base;
test.before(async () => {
  config.odDevTools = true;
  const s = await start(0);
  base = `http://127.0.0.1:${s.address().port}`;
});
test.after(() => server.close());

/** A fresh, empty event store (no summaries: the samples stand in while dev tools are on). */
const fresh = () => store.useDatabase(':memory:');

let n = 0;
function summary(over = {}) {
  n += 1;
  return {
    callId: `c-${n}`,
    jobId: `j-${n}`,
    service: 'wash',
    lang: 'en',
    kind: 'booking',
    ringReasons: null,
    startedAt: iso(NOW - 10 * 60_000),
    endedAt: iso(NOW - 9 * 60_000),
    seconds: 60,
    outcome: 'paid',
    turns: { caller: 2, rules: 2, claude: 0, unclear: 0 },
    fallbackReplies: 0,
    sayAgain: 0,
    silences: 0,
    screenBackup: null,
    claudeTimeouts: 0,
    sttFailures: 0,
    browserSpeech: false,
    reconnects: 0,
    firstWordMs: { median: 800, p95: 1200 },
    handover: null,
    missed: [],
    transcript: [],
    ...over,
  };
}

/** Real summaries, saved as call.summary events (what W3 publishes at the end of each call). */
function seed(list) {
  fresh();
  for (const s of list) events.publish({ type: 'call.summary', jobId: s.jobId, data: s });
  return list;
}

async function get(path, headers = STAFF) {
  const res = await fetch(base + path, { headers });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, type, headers: res.headers, body: type.includes('json') ? await res.json() : await res.text() };
}
async function post(path, body, headers = STAFF) {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

/* ---------- points ---------- */

test('points: every sample call scores exactly the contract table, with its reasons', () => {
  const want = {
    'call-fx-draft': [0, []],
    'call-od-sample-2': [7, ['Options sent to the screen (not understood)', '2 unclear turns', '2 Claude timeouts', 'First words slow (p95 3.4 s)']],
    'call-fx-flagged': [0, []], // handed over for safety: no points
    'call-od-sample-4': [6, ['Booking call dropped before paying', 'Options sent to the screen (weak connection)', 'Speech-to-text failed, browser speech recognition used']],
    'call-od-sample-5': [1, ['First words slow (p95 3.1 s)']],
    'call-fx-refunded-ring': [0, []],
    'call-od-sample-7': [2, ['Handed to a person (out of scope)']],
    'call-fx-partner_cancelled-ring': [0, []],
    'call-od-sample-9': [0, []],
    'call-od-sample-10': [0, []],
  };
  assert.deepEqual(Object.keys(want).sort(), SAMPLES.summaries.map((s) => s.callId).sort(), 'every sample call is checked');
  for (const s of SAMPLES.summaries) {
    const { points, reasons, breakdown } = learning.points(s);
    assert.deepEqual([points, reasons], want[s.callId], s.callId);
    assert.equal(breakdown.reduce((a, r) => a + r.points, 0), points, `${s.callId}: the breakdown adds up`);
  }
});

test('points: the other rows (hung up, over 4 minutes, say again and silences), and only booking calls count as dropped', () => {
  const hung = learning.points(summary({ outcome: 'hung_up', seconds: 300, sayAgain: 1, silences: 2 }));
  assert.equal(hung.points, 3 + 1 + 1.5);
  assert.deepEqual(hung.reasons, ['Caller hung up before paying', 'Booking call over 4 minutes', '1 “say that again”, 2 silences']);
  assert.equal(learning.points(summary({ kind: 'status', outcome: 'dropped', seconds: 300 })).points, 0, 'a dropped status call, however long, scores nothing');
  assert.equal(learning.points(summary({ firstWordMs: { median: 900, p95: 2500 } })).points, 0, 'p95 of exactly 2.5 s is not over');
  assert.equal(learning.points(summary({ sttFailures: 3, browserSpeech: true })).points, 1, 'speech-to-text trouble counts once');
  assert.equal(learning.points({ callId: 'bare' }).points, 0, 'a summary with missing fields still scores');
});

/* ---------- worst calls ---------- */

test('worst calls: most points first, newest first when tied, top 10, no zero-point calls', () => {
  fresh();
  assert.deepEqual(learning.worst({ range: 'all' }).map((s) => [s.callId, s.points]), [['call-od-sample-2', 7], ['call-od-sample-4', 6], ['call-od-sample-7', 2], ['call-od-sample-5', 1]], 'the samples, while there is nothing real');

  const list = [];
  for (let i = 0; i < 12; i++) list.push(summary({ callId: `tie-${i}`, startedAt: iso(NOW - (20 - i) * 60_000), turns: { caller: 1, rules: 0, claude: 0, unclear: 1 }, missed: [{ text: 'x', lang: 'en', stage: 'other' }] }));
  list.push(summary({ callId: 'big', startedAt: iso(NOW - 60 * 60_000), outcome: 'dropped', screenBackup: 'silence' }));
  list.push(summary({ callId: 'clean' }));
  seed(list);
  const worst = learning.worst({ range: 'all', now: NOW });
  assert.equal(worst.length, 10);
  assert.equal(worst[0].callId, 'big', 'the most points first, even though it is the oldest');
  assert.deepEqual(worst.slice(1).map((s) => s.callId), ['tie-11', 'tie-10', 'tie-9', 'tie-8', 'tie-7', 'tie-6', 'tie-5', 'tie-4', 'tie-3'], 'tied calls: newest first');
  assert.ok(!worst.some((s) => s.callId === 'clean'));
  assert.ok(!learning.worst({ range: 'all', now: NOW }).some((s) => s.sample), 'real summaries replace the samples');
});

/* ---------- missed words ---------- */

test('missed words: grouped by stage and language, counted, at most 3 examples with their English', () => {
  const m = (text, lang, stage, min) => ({ text, lang, stage, at: iso(NOW - min * 60_000) });
  seed([
    summary({
      lang: 'hi',
      turns: { caller: 3, rules: 0, claude: 0, unclear: 3 },
      missed: [m('वो बीच वाली', 'hi', 'pick', 9), m('बीच वाली दे दो', 'hi', 'pick', 8), m('हाँ जी बिल्कुल', 'hi', 'yes_no', 7)],
      transcript: [{ who: 'caller', text: 'वो बीच वाली', en: 'The middle one.', lane: null }],
    }),
    summary({ lang: 'hi', turns: { caller: 3, rules: 0, claude: 0, unclear: 3 }, missed: [m('बीच वाला', 'hi', 'pick', 5), m('दूसरा वाला', 'hi', 'pick', 4), m('वो बीच वाली', 'hi', 'pick', 3)] }),
    summary({ lang: 'ta', turns: { caller: 1, rules: 0, claude: 0, unclear: 1 }, missed: [m('நடுவுல உள்ளது', 'ta', 'pick', 2)] }),
    summary({ lang: 'kn', turns: { caller: 1, rules: 0, claude: 0, unclear: 1 }, missed: [{ text: 'ಏನೋ', stage: 'nonsense' }] }), // no lang, unknown stage
  ]);
  const groups = learning.missed({ range: 'all', now: NOW });
  assert.deepEqual(
    groups.map((g) => [g.stage, g.lang, g.count]),
    [['pick', 'hi', 5], ['pick', 'ta', 1], ['yes_no', 'hi', 1], ['other', 'kn', 1]],
    'most first; then the most recently missed',
  );
  const hiPick = groups[0];
  assert.deepEqual([hiPick.stage, hiPick.lang, hiPick.count], ['pick', 'hi', 5]);
  assert.equal(hiPick.examples.length, 3, 'at most three examples');
  assert.deepEqual(hiPick.examples.map((x) => x.text), ['वो बीच वाली', 'दूसरा वाला', 'बीच वाला'], 'distinct words, newest first');
  assert.equal(groups.find((g) => g.lang === 'kn').stage, 'other', 'an unknown stage is "other", the language comes from the call');
  assert.equal(groups.length, 4);
  // English for an example comes from the caller's line with the same words.
  fresh();
  const sample = learning.missed({ range: 'all' });
  assert.deepEqual(sample.map((g) => [g.stage, g.lang, g.count]), [['pick', 'hi', 2]]);
  assert.deepEqual(sample[0].examples.map((x) => x.en), ['The middle one.', 'Give me the middle one.']);
});

/* ---------- numbers ---------- */

test('voice numbers: counted from a seeded day, overall and per language, today vs this week', () => {
  seed([
    summary({ lang: 'en', outcome: 'paid', turns: { caller: 4, rules: 3, claude: 1, unclear: 0 }, firstWordMs: { median: 700, p95: 1000 } }),
    summary({ lang: 'hi', outcome: 'paid', screenBackup: 'not_understood', sayAgain: 1, turns: { caller: 4, rules: 1, claude: 1, unclear: 2 }, claudeTimeouts: 1, fallbackReplies: 1, firstWordMs: { median: 1500, p95: 3000 }, transcript: [{ who: 'screen', text: 'Tapped: Exide 35Ah' }] }),
    summary({ lang: 'hi', outcome: 'dropped', screenBackup: 'weak_connection', sttFailures: 2, browserSpeech: true, silences: 2, turns: { caller: 2, rules: 2, claude: 0, unclear: 0 }, firstWordMs: { median: 1100, p95: 2000 } }),
    summary({ lang: 'ta', outcome: 'handover', handover: { reason: 'safety' }, service: 'breakdown', turns: { caller: 1, rules: 1, claude: 0, unclear: 0 }, firstWordMs: { median: 600, p95: 800 } }),
    summary({ lang: 'en', kind: 'ring', ringReasons: ['late'], outcome: 'status_given', turns: { caller: 1, rules: 1, claude: 0, unclear: 0 }, firstWordMs: { median: 900, p95: 1100 } }),
    summary({ lang: 'en', kind: 'status', outcome: 'handover', handover: { reason: 'asked' }, startedAt: iso(NOW - 3 * 86_400_000), turns: { caller: 1, rules: 0, claude: 1, unclear: 0 } }), // 3 days ago
    summary({ lang: 'te', startedAt: iso(NOW - 10 * 86_400_000) }), // too old for the week
  ]);
  const jobs = [{ id: 'j', rings: [{ id: 'r1', state: 'answered', at: iso(NOW - 60_000) }, { id: 'r2', state: 'missed', at: iso(NOW - 120_000) }, { id: 'r3', state: 'declined', at: iso(NOW - 5 * 86_400_000) }] }];

  const today = learning.numbers({ range: 'today', now: NOW, jobs });
  const o = today.overall;
  assert.equal(today.sample, false);
  assert.equal(o.calls, 5);
  assert.deepEqual(o.byKind, { booking: 4, status: 0, ring: 1 });
  assert.equal(o.paidJobs, 2);
  assert.equal(o.paidNoPerson, 2);
  assert.equal(o.paidNoPersonShare, 1);
  assert.deepEqual(o.picks, { voice: 1, screen: 1 });
  assert.deepEqual(o.screenBackups, { not_understood: 1, weak_connection: 1 });
  assert.deepEqual(o.turns, { caller: 12, rules: 8, claude: 2, unclear: 2 });
  assert.deepEqual(o.perCall, { unclear: 0.4, sayAgain: 0.2, silences: 0.4 });
  assert.equal(o.claudeTimeouts, 1);
  assert.equal(o.fallbackReplies, 1);
  assert.equal(o.sttFailures, 2);
  assert.equal(o.browserSpeechCalls, 1);
  assert.equal(o.browserSpeechShare, 0.2);
  assert.deepEqual(o.firstWordMs, { median: 900, p95: 3000 });
  assert.deepEqual(o.handovers, { safety: 1 });
  assert.equal(o.dropped, 1);
  assert.deepEqual(o.rings, { ringing: 0, answered: 1, declined: 0, missed: 1, spoken_in_call: 0 });

  const hi = today.byLang.hi;
  assert.equal(hi.calls, 2);
  assert.deepEqual(hi.turns, { caller: 6, rules: 3, claude: 1, unclear: 2 });
  assert.deepEqual(hi.screenBackups, { not_understood: 1, weak_connection: 1 });
  assert.equal(today.byLang.kn.calls, 0);
  assert.deepEqual(Object.keys(today.byLang), ['en', 'hi', 'kn', 'ta', 'te']);

  const week = learning.numbers({ range: 'week', now: NOW, jobs });
  assert.equal(week.overall.calls, 6, 'the week has the call from 3 days ago, not the one from 10 days ago');
  assert.deepEqual(week.overall.handovers, { safety: 1, asked: 1 });
  assert.deepEqual(week.overall.rings, { ringing: 0, answered: 1, declined: 1, missed: 1, spoken_in_call: 0 });
  assert.equal(learning.numbers({ range: 'all', now: NOW, jobs }).overall.calls, 7);
});

test('samples stand in only with dev tools on and nothing real saved', () => {
  fresh();
  assert.equal(learning.summaries({ range: 'all' }).length, SAMPLES.summaries.length);
  assert.ok(learning.summaries({ range: 'today', now: Date.parse('2027-03-01T08:00:00Z') }).every((s) => s.sample), 'samples ignore the range');
  config.odDevTools = false;
  try {
    assert.equal(learning.summaries({ range: 'all' }).length, 0);
    assert.equal(learning.lessons().length, 0);
  } finally {
    config.odDevTools = true;
  }
});

/* ---------- routes ---------- */

const ROUTES = [
  ['GET', '/api/od/desk/jobs'],
  ['GET', '/api/od/desk/stream'],
  ['GET', '/api/od/desk/voice?range=today'],
  ['GET', '/api/od/desk/overview?range=today'],
  ['GET', '/api/od/desk/calls?sort=worst'],
  ['GET', '/api/od/desk/calls/call-od-sample-2'],
  ['POST', '/api/od/desk/calls/call-od-sample-2/lessons'],
  ['POST', '/api/od/desk/lessons/ls-1/fixed'],
  ['GET', '/api/od/desk/lessons'],
  ['GET', '/api/od/desk/learning/missed'],
  ['GET', '/api/od/desk/learning/export?format=md'],
  ['GET', '/api/od/desk/learning/export?format=json'],
  ['GET', '/api/od/desk/metrics'],
];

test('every desk route answers 401 without staff, and changes nothing', async () => {
  fresh();
  for (const [method, path] of ROUTES) {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? JSON.stringify({ opId: 'x', text: 'sneaky', tag: 'other' }) : undefined });
    assert.equal(res.status, 401, `${method} ${path}`);
    await res.body?.cancel();
  }
  const wrong = await fetch(`${base}/api/od/desk/voice`, { headers: { 'x-staff-pass': 'nope' } });
  assert.equal(wrong.status, 401);
  assert.equal(events.history({ types: ['call.lesson'] }).length, 0, 'no lesson was written');
  assert.equal((await get('/api/od/desk/metrics')).body.workstream, 'W6', 'the business numbers come later');
});

test('desk jobs: real jobs once jobs.js exists, the fixtures until then; filtered by state', async () => {
  const r = await get('/api/od/desk/jobs');
  assert.equal(r.status, 200);
  assert.ok(['jobs', 'fixtures'].includes(r.body.source));
  if (r.body.source === 'fixtures') {
    assert.equal(r.body.jobs.length, fixtures.names().length);
    const times = r.body.jobs.map((j) => Date.parse(j.createdAt));
    assert.deepEqual(times, [...times].sort((a, b) => b - a), 'newest first');
  }
  const late = await get('/api/od/desk/jobs?state=en_route');
  assert.ok(late.body.jobs.every((j) => j.state === 'en_route'));
});

test('calls, one call, voice numbers and missed words over HTTP (samples)', async () => {
  fresh();
  const worst = await get('/api/od/desk/calls?sort=worst&range=all');
  assert.equal(worst.status, 200);
  assert.equal(worst.body.sample, true);
  assert.equal(worst.body.calls[0].callId, 'call-od-sample-2');
  assert.equal(worst.body.calls[0].points, 7);
  assert.equal(worst.body.calls[0].transcript, undefined, 'the list has no transcripts');
  assert.equal(worst.body.calls[0].openLessons, 1);
  const newest = await get('/api/od/desk/calls?sort=newest&range=all');
  assert.equal(newest.body.calls[0].callId, 'call-od-sample-10');
  assert.deepEqual((await get('/api/od/desk/calls?lang=hi&range=all')).body.calls.map((c) => c.callId), ['call-od-sample-2', 'call-od-sample-9']);
  assert.deepEqual((await get('/api/od/desk/calls?outcome=dropped&range=all')).body.calls.map((c) => c.callId), ['call-od-sample-4']);

  const one = await get('/api/od/desk/calls/call-od-sample-2');
  assert.equal(one.body.call.points, 7);
  assert.equal(one.body.call.transcript.length, 9);
  assert.deepEqual(one.body.lessons.map((l) => l.id), ['ls-1']);
  assert.equal((await get('/api/od/desk/calls/nope')).status, 404);

  const voice = await get('/api/od/desk/voice?range=all');
  assert.equal(voice.body.overall.calls, SAMPLES.summaries.length);
  assert.equal(voice.body.byLang.hi.calls, 2);
  const missed = await get('/api/od/desk/learning/missed?range=all');
  assert.deepEqual(missed.body.missed.map((g) => [g.stage, g.lang, g.count]), [['pick', 'hi', 2]]);
});

/** Open the desk stream and collect `count` events of these types. */
function listen(types, count) {
  let req;
  const done = new Promise((resolve, reject) => {
    const got = [];
    req = http.get(`${base}/api/od/desk/stream?pass=test-pass`, (res) => {
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = block.split('\n').find((l) => l.startsWith('data: '));
          if (!data) continue;
          const e = JSON.parse(data.slice(6));
          if (types.includes(e.type)) got.push(e);
          if (got.length >= count) {
            req.destroy();
            resolve(got);
          }
        }
      });
    });
    req.on('error', (err) => (err.code === 'ECONNRESET' ? null : reject(err)));
  });
  return { done, ready: new Promise((r) => req.on('response', r)) };
}

test('lessons: written and marked fixed through the routes, saved as call.lesson events, opId replay changes nothing', async () => {
  fresh();
  const stream = listen(['call.lesson'], 2);
  await stream.ready;

  const bad = await post('/api/od/desk/calls/call-od-sample-4/lessons', { opId: 'op-bad', text: 'x', tag: 'vibes' });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.fields, ['tag']);
  assert.equal((await post('/api/od/desk/calls/call-od-sample-4/lessons', { text: 'no opId', tag: 'flow' })).status, 400);
  assert.equal((await post('/api/od/desk/calls/nope/lessons', { opId: 'op-x', text: 'Hello', tag: 'flow' })).status, 404);

  const text = 'Put the options on screen as soon as the connection reconnects, not after the second try.';
  const w = await post('/api/od/desk/calls/call-od-sample-4/lessons', { opId: 'op-w1', text, tag: 'flow' });
  assert.equal(w.status, 200);
  assert.equal(w.body.ok, true);
  const lesson = w.body.lesson;
  assert.deepEqual([lesson.callId, lesson.text, lesson.tag, lesson.fixed, lesson.by], ['call-od-sample-4', text, 'flow', false, 'Desk']);
  const again = await post('/api/od/desk/calls/call-od-sample-4/lessons', { opId: 'op-w1', text, tag: 'flow' });
  assert.equal(again.body.lesson.id, lesson.id, 'the same opId returns the first result');

  const open = await get('/api/od/desk/lessons?state=open');
  assert.ok(open.body.lessons.some((l) => l.id === lesson.id));
  assert.deepEqual((await get('/api/od/desk/calls/call-od-sample-4')).body.lessons.map((l) => l.id), [lesson.id]);

  const f = await post(`/api/od/desk/lessons/${lesson.id}/fixed`, { opId: 'op-f1' });
  assert.equal(f.status, 200);
  assert.equal(f.body.lesson.fixed, true);
  assert.ok(f.body.lesson.fixedAt);
  assert.equal((await post(`/api/od/desk/lessons/${lesson.id}/fixed`, { opId: 'op-f2' })).body.lesson.fixed, true, 'fixing twice is fine');
  assert.equal((await post('/api/od/desk/lessons/ls-nope/fixed', { opId: 'op-f3' })).status, 404);

  const fixed = await get('/api/od/desk/lessons?state=fixed');
  assert.deepEqual(fixed.body.lessons.map((l) => l.id), [lesson.id]);
  assert.ok(!(await get('/api/od/desk/lessons?state=open')).body.lessons.some((l) => l.id === lesson.id));

  const saved = events.history({ types: ['call.lesson'] });
  assert.equal(saved.length, 2, 'one event when written, one when fixed; replays and no-ops add none');
  assert.deepEqual(saved.map((e) => e.data.action), ['written', 'fixed']);
  assert.equal(saved[0].jobId, 'od-sample-4', 'saved against the job, so history({jobId}) finds it');
  const live = await stream.done;
  assert.deepEqual(live.map((e) => e.data.lesson.id), [lesson.id, lesson.id], 'the desk stream gets both');

  // A sample lesson can be fixed too.
  assert.equal((await post('/api/od/desk/lessons/ls-2/fixed', { opId: 'op-f4' })).body.lesson.fixed, true);
});

test('export: Markdown with the worst calls, their transcripts and lessons, and the missed words; JSON too', async () => {
  fresh();
  await post('/api/od/desk/calls/call-od-sample-7/lessons', { opId: 'op-e1', text: 'Offer an AC booking through the repair flow instead of only a person.', tag: 'flow' });
  const md = await get('/api/od/desk/learning/export?format=md');
  assert.equal(md.status, 200);
  assert.match(md.type, /text\/markdown/);
  assert.match(md.headers.get('content-disposition'), /attachment; filename="carfix-voice-learning-\d{4}-\d{2}-\d{2}\.md"/);
  const text = md.body;
  assert.match(text, /^# CarFix voice learning/);
  for (const id of ['call-od-sample-2', 'call-od-sample-4', 'call-od-sample-7', 'call-od-sample-5']) assert.ok(text.includes(id), `worst call ${id}`);
  assert.ok(!text.includes('### 5.'), 'only the calls that scored');
  assert.ok(text.indexOf('call-od-sample-2') < text.indexOf('call-od-sample-4'), 'worst first');
  assert.ok(text.includes('Offer an AC booking through the repair flow'), 'a new lesson');
  assert.ok(text.includes(SAMPLES.lessons[1].text), 'the sample lessons');
  assert.ok(text.includes('The middle one.'), 'English under the transcript lines');
  assert.match(text, /## Missed words[\s\S]*\| pick \| Hindi \| 2 \|/);

  const json = await get('/api/od/desk/learning/export?format=json');
  assert.equal(json.status, 200);
  assert.deepEqual(json.body.worst.map((s) => s.callId), ['call-od-sample-2', 'call-od-sample-4', 'call-od-sample-7', 'call-od-sample-5']);
  assert.ok(json.body.worst.find((s) => s.callId === 'call-od-sample-7').lessons.some((l) => l.tag === 'flow'));
  assert.equal(json.body.missed[0].count, 2);
  assert.ok(json.body.lessons.length >= 3);

  // Directly: the md holds what is real once real summaries exist.
  seed([summary({ callId: 'real-1', outcome: 'dropped', lang: 'kn', missed: [{ text: 'ಮಧ್ಯದ್ದು', lang: 'kn', stage: 'pick' }], turns: { caller: 1, rules: 0, claude: 0, unclear: 1 } })]);
  const real = learning.exportArchive({ format: 'md', now: NOW }).body;
  assert.ok(real.includes('real-1') && !real.includes('call-od-sample-2'));
  assert.ok(real.includes('ಮಧ್ಯದ್ದು'));
});
