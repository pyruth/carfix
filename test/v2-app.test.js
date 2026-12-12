'use strict';

// V2 app contract (app-client.js), the in-memory app (app-mock.js) and the contract fixtures.
process.env.ANTHROPIC_API_KEY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createAppClient, validateRequest, validateResponse, COMMANDS } = require('../server/voice/app-client');
const { createAppMock } = require('../server/voice/app-mock');
const pricing = require('../server/pricing');

const NOW = Date.parse('2026-12-12T06:30:00Z');
const clock = { now: () => NOW };
const fixture = (name) => require(path.join(__dirname, '..', 'contracts', 'fixtures', `${name}.json`));

const intake = (over = {}) => ({
  opId: 'op-1',
  callId: 'call-1',
  turnSeq: 1,
  lang: 'en',
  customerId: 'cust-priya',
  vehicle: { carId: 'maruti-swift', year: 2019 },
  symptoms: [{ id: 's1', rawPhrase: 'brakes squeak', jobCode: 'BRK-SVC', position: null, certainty: 'medium', source: 'rules' }],
  ...over,
});

test('the fixtures follow the contract', () => {
  for (const name of ['policy', 'case', 'quote', 'visit']) {
    const f = fixture(name);
    assert.deepEqual(validateRequest(f.command, f.request), [], `${name} request`);
    assert.deepEqual(validateResponse(f.command, f.response), [], `${name} response`);
  }
  assert.equal(fixture('policy').response.serviceArea.city, 'bengaluru');
  assert.equal(fixture('policy').response.visitFeePaise, 20000);
  assert.equal(fixture('policy').response.cutoffs.freeChangeHours, 3);
});

test('the quote fixture is exactly what the price table gives', () => {
  const q = fixture('quote').response;
  const p = pricing.quote({ carId: 'maruti-swift', year: 2019, jobCodes: ['BRK-SVC', 'AC-SVC'], visitFeePaise: 20000, now: new Date(NOW), city: 'bengaluru' });
  assert.deepEqual(q.lines, p.lines);
  assert.equal(q.totalPaise, p.totalPaise);
});

test('the mock implements every command', () => {
  const mock = createAppMock({ clock });
  for (const cmd of COMMANDS) assert.equal(typeof mock[cmd], 'function', cmd);
  assert.throws(() => createAppClient({}), /missing/);
});

test('a request that breaks the contract never reaches the app', async () => {
  let called = false;
  const mock = createAppMock({ clock });
  const violations = [];
  const app = createAppClient({ ...mock, putIntake: () => { called = true; } }, { onViolation: (v) => violations.push(v) });
  const r = await app.putIntake(intake({ lang: 'fr', opId: '' }));
  assert.equal(r.ok, false);
  assert.equal(r.error, 'invalid');
  assert.ok(r.fields.some((f) => /lang/.test(f)));
  assert.ok(r.fields.some((f) => /opId/.test(f)));
  assert.equal(called, false);
  assert.equal(violations[0].side, 'request');
});

test('an exception, a timeout or a malformed reply reaches the engine as unavailable', async () => {
  const mock = createAppMock({ clock });
  const violations = [];
  const app = createAppClient(
    {
      ...mock,
      getPolicy: () => { throw new Error('db down'); },
      getCatalog: () => new Promise(() => {}),
      putIntake: () => ({ ok: true, caseId: 'c1' }), // no caseVersion
    },
    { timeoutMs: 30, onViolation: (v) => violations.push(v) },
  );
  assert.deepEqual(await app.getPolicy(), { ok: false, error: 'unavailable', reason: 'exception' });
  assert.deepEqual(await app.getCatalog(), { ok: false, error: 'unavailable', reason: 'timeout' });
  assert.deepEqual(await app.putIntake(intake()), { ok: false, error: 'unavailable', reason: 'contract' });
  assert.equal(violations[0].side, 'response');
});

test('postEvents never throws and never blocks', () => {
  const mock = createAppMock({ clock });
  const app = createAppClient({ ...mock, postEvents: () => { throw new Error('nope'); } });
  assert.doesNotThrow(() => app.postEvents('call-1', [{ type: 'call.started' }]));
  const app2 = createAppClient({ ...mock, postEvents: () => Promise.reject(new Error('later')) });
  assert.doesNotThrow(() => app2.postEvents('call-1', [{ type: 'call.started' }]));
});

test('the case: created on the first fact, versioned, idempotent by opId', async () => {
  const mock = createAppMock({ clock, seed: 'demo' });
  const app = createAppClient(mock);
  const a = await app.putIntake(intake());
  assert.equal(a.ok, true);
  assert.equal(a.caseVersion, 1);
  const again = await app.putIntake(intake());
  assert.deepEqual(again, a, 'same opId, same result');
  const b = await app.putIntake(intake({ opId: 'op-2', expectedCaseVersion: 1, vehicle: { carId: 'maruti-baleno', year: 2019 } }));
  assert.equal(b.caseVersion, 2);
  const unchanged = await app.putIntake(intake({ opId: 'op-3', expectedCaseVersion: 2, vehicle: { carId: 'maruti-baleno', year: 2019 } }));
  assert.equal(unchanged.caseVersion, 2, 'no change, no new version');
  const stale = await app.putIntake(intake({ opId: 'op-4', expectedCaseVersion: 1 }));
  assert.deepEqual(stale, { ok: false, error: 'stale_version', current: { caseVersion: 2 } });
  const bad = await app.putIntake(intake({ opId: 'op-5', expectedCaseVersion: 2, vehicle: { carId: 'hindustan-contessa', year: 1998 } }));
  assert.equal(bad.error, 'invalid');
});

test('quote and confirm: from the price table, version-checked, one inbox delivery per opId', async () => {
  const mock = createAppMock({ clock, seed: 'demo' });
  const app = createAppClient(mock);
  const c = await app.putIntake(intake());
  const q = await app.quote({ opId: 'q1', callId: 'call-1', caseId: c.caseId, turnSeq: 2, expectedCaseVersion: c.caseVersion });
  assert.equal(q.ok, true);
  assert.equal(q.lines[0].pricePaise, q.lines[0].partsPaise + q.lines[0].labourPaise);
  const consent = { promptId: 'ask_link', turnSeq: 3, at: new Date(NOW).toISOString() };
  const stale = await app.confirm({ opId: 'k0', caseId: c.caseId, turnSeq: 3, expectedCaseVersion: c.caseVersion, quoteVersion: q.quoteVersion + 1, channel: 'whatsapp', consent });
  assert.equal(stale.error, 'stale_version');
  const ok = await app.confirm({ opId: 'k1', caseId: c.caseId, turnSeq: 3, expectedCaseVersion: c.caseVersion, quoteVersion: q.quoteVersion, channel: 'whatsapp', consent });
  assert.deepEqual(Object.keys(ok).sort(), ['caseRef', 'delivery', 'ok', 'simulated']);
  assert.equal(ok.simulated, true);
  const replay = await app.confirm({ opId: 'k1', caseId: c.caseId, turnSeq: 3, expectedCaseVersion: c.caseVersion, quoteVersion: q.quoteVersion, channel: 'whatsapp', consent });
  assert.deepEqual(replay, ok);
  assert.equal(mock.listInbox('cust-priya').length, 2, 'the same opId delivers once');
  assert.equal(mock.getCase(ok.caseRef).state, 'link_sent');
});

test('a car, year or job the table cannot price is not_found', async () => {
  const mock = createAppMock({ clock });
  const app = createAppClient(mock);
  const c = await app.putIntake(intake({ vehicle: { carId: 'maruti-baleno', year: 2010 } })); // Baleno from 2015
  const q = await app.quote({ opId: 'q1', callId: 'call-1', caseId: c.caseId, turnSeq: 2, expectedCaseVersion: c.caseVersion });
  assert.deepEqual(q, { ok: false, error: 'not_found', what: 'year' });
});

test('handoff tickets: one open ticket per call; an emergency makes it urgent and first', async () => {
  const mock = createAppMock({ clock });
  const app = createAppClient(mock);
  const base = { callId: 'call-a', kind: 'wants_human', urgent: false, triggerPhrase: 'agent please', lang: 'en', symptoms: [], corrections: [] };
  const a = await app.createHandoff({ ...base, opId: 'h1' });
  await app.createHandoff({ ...base, opId: 'h2', callId: 'call-b' });
  const a2 = await app.createHandoff({ ...base, opId: 'h3', kind: 'emergency', urgent: true, triggerPhrase: 'smoke now' });
  assert.equal(a2.ticketId, a.ticketId);
  const queued = mock.listTickets().sort((x, y) => x.position - y.position);
  assert.deepEqual(queued.map((t) => [t.callId, t.urgent]), [['call-a', true], ['call-b', false]]);
  assert.deepEqual(await app.setHandoffState({ ticketId: a.ticketId, state: 'connected' }), { ok: true });
  assert.equal((await app.setHandoffState({ ticketId: 'nope', state: 'ended' })).error, 'not_found');
  assert.equal((await app.setHandoffState({ ticketId: a.ticketId, state: 'lost' })).error, 'invalid');
});

test('visits: versions, consequences after the free-change cutoff, slots, actions', async () => {
  const mock = createAppMock({ clock, seed: 'demo' });
  const app = createAppClient(mock);
  const [v] = await app.upcomingVisits({ customerId: 'cust-priya' });
  const full = await app.getVisit(v.visitId);
  assert.deepEqual(full.allowedActions, ['confirm', 'reschedule', 'cancel']);
  assert.equal(full.consequences.cancel.retainedPaise, 0);
  const slots = await app.visitSlots(v.visitId);
  assert.ok(slots.length >= 2);
  assert.ok(slots.every((s) => s.window.start !== full.window.start));
  const consent = { promptId: 'confirm_reschedule', turnSeq: 4, at: new Date(NOW).toISOString() };
  assert.equal((await app.visitAction({ opId: 'v0', visitId: v.visitId, turnSeq: 4, expectedVisitVersion: 1, action: 'reschedule', consent })).error, 'invalid');
  const moved = await app.visitAction({ opId: 'v1', visitId: v.visitId, turnSeq: 4, expectedVisitVersion: 1, action: 'reschedule', slotId: slots[0].slotId, consent });
  assert.deepEqual(moved, { ok: true, visitVersion: 2, window: slots[0].window });
  const stale = await app.visitAction({ opId: 'v2', visitId: v.visitId, turnSeq: 5, expectedVisitVersion: 1, action: 'cancel', consent });
  assert.deepEqual(stale, { ok: false, error: 'stale_version', current: { visitVersion: 2 } });

  // A visit in two hours is past the free-change cutoff.
  const late = mock.addVisit({ customerId: 'cust-meena', carName: 'Hyundai i20', start: { dayOffset: 0, hour: 14 } });
  const lateView = await app.getVisit(late.visitId);
  assert.equal(lateView.consequences.cancel.retainedPaise, 20000);
  assert.equal(lateView.consequences.lateReschedule.forfeitPaise, 20000);

  // A locked visit allows only confirm.
  const [ravi] = await app.upcomingVisits({ customerId: 'cust-ravi' });
  const locked = await app.visitAction({ opId: 'v3', visitId: ravi.visitId, turnSeq: 1, expectedVisitVersion: 1, action: 'cancel', consent });
  assert.deepEqual(locked, { ok: false, error: 'not_allowed', allowedActions: ['confirm'] });
  assert.equal((await app.getVisit('visit-none')).error, 'not_found');
});

test('switches: the whole app unavailable, or one command failing once', async () => {
  const mock = createAppMock({ clock, seed: 'demo' });
  const app = createAppClient(mock);
  mock.setUnavailable(true);
  assert.equal((await app.getPolicy()).error, 'unavailable');
  mock.setUnavailable(false);
  assert.equal((await app.getPolicy()).ok, undefined);
  mock.failNext('getPolicy', 'unavailable');
  assert.equal((await app.getPolicy()).error, 'unavailable');
  assert.equal((await app.getPolicy()).version, '2026-12-12.1');
});
