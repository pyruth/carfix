'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeClock } = require('./voice-helpers');
const { createBridge } = require('../server/voice/bridge');
const { createCallTiming, summary, resetSummary } = require('../server/voice/timing');

function fakeSocket() {
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    send(data, opts) {
      this.sent.push({ data, opts });
    },
  };
}

test('The bridge copies frames both ways, unchanged', () => {
  const customer = fakeSocket();
  const desk = fakeSocket();
  const b = createBridge({ customer, desk });
  const up = Buffer.from([1, 0, 0, 0, 20, 0, 0, 0, 9, 9]);
  const down = Buffer.from([7, 0, 0, 0, 40, 0, 0, 0, 3, 3]);
  assert.equal(b.fromCustomer(up), true);
  assert.equal(b.fromDesk(down), true);
  assert.equal(desk.sent[0].data, up);
  assert.deepEqual(desk.sent[0].opts, { binary: true });
  assert.equal(customer.sent[0].data, down);
  assert.deepEqual(b.stats(), { toDesk: 1, toCustomer: 1, dropped: 0 });
});

test('A side that cannot keep up loses frames instead of queueing them', () => {
  const customer = fakeSocket();
  const desk = fakeSocket();
  const drops = [];
  const b = createBridge({ customer, desk, maxBufferedBytes: 1000, onDrop: (side, n) => drops.push([side, n]) });
  desk.bufferedAmount = 5000;
  assert.equal(b.fromCustomer(Buffer.alloc(10)), false);
  assert.equal(desk.sent.length, 0);
  assert.deepEqual(drops, [['toDesk', 1]]);
  desk.bufferedAmount = 0;
  assert.equal(b.fromCustomer(Buffer.alloc(10)), true);
  // Closed sockets and a stopped bridge send nothing.
  customer.readyState = 3;
  assert.equal(b.fromDesk(Buffer.alloc(10)), false);
  b.stop();
  assert.equal(b.open, false);
  assert.equal(b.fromCustomer(Buffer.alloc(10)), false);
  assert.deepEqual(b.stats(), { toDesk: 1, toCustomer: 0, dropped: 1 });
});

test('Turn timing: stage times, spans, one call.timing per turn, and a summary', () => {
  resetSummary();
  const clock = fakeClock(0);
  const emitted = [];
  const t = createCallTiming({ callId: 'c1', clock, emit: (e) => emitted.push(e) });

  t.startTurn(1, { lastVoiceAt: 0, finalAt: 400 });
  clock.advance(400);
  clock.advance(500);
  t.mark('conductorDone'); // 900
  clock.advance(200);
  t.mark('firstAudio'); // 1100
  t.mark('firstAudio'); // only the first counts
  clock.advance(150);
  t.mark('playedStarted'); // 1250, closes the turn
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0], {
    callId: 'c1',
    turnSeq: 1,
    at: { lastVoice: 0, final: 400, conductorDone: 900, firstAudio: 1100, playedStarted: 1250 },
    spans: { endpointMs: 400, conductorMs: 500, firstAudioMs: 700, deliveryMs: 150, totalMs: 1250 },
  });

  // A typed turn has no lastVoice: the total counts from the final text.
  t.startTurn(2, { finalAt: clock.now() });
  clock.advance(100);
  t.mark('playedStarted');
  assert.equal(emitted[1].spans.totalMs, 100);
  assert.equal(emitted[1].spans.endpointMs, undefined);

  // A turn that never played is emitted when the next starts, or at the end.
  t.startTurn(3, {});
  t.mark('conductorDone');
  t.finish();
  assert.equal(emitted.length, 3);
  t.mark('playedStarted'); // no open turn: ignored
  assert.equal(emitted.length, 3);

  const s = summary();
  assert.deepEqual(s.totalMs, { count: 2, median: 100, p95: 1250 });
  assert.equal(s.conductorMs.count, 2);
});

test('The last 50 turns are kept, newest first, with stage times and no words', () => {
  const { recentTurns } = require('../server/voice/timing');
  resetSummary();
  const clock = fakeClock(0);
  const t = createCallTiming({ callId: 'c9', clock });
  for (let n = 1; n <= 60; n++) {
    t.startTurn(n, { finalAt: clock.now() });
    clock.advance(10);
    t.mark('playedStarted');
  }
  const turns = recentTurns();
  assert.equal(turns.length, 50);
  assert.equal(turns[0].turnSeq, 60);
  assert.equal(turns[49].turnSeq, 11);
  assert.deepEqual(Object.keys(turns[0]).sort(), ['at', 'callId', 'spans', 'turnSeq']);
  assert.equal(turns[0].spans.totalMs, 10);
  assert.equal(recentTurns(5).length, 5);
  assert.deepEqual(recentTurns(0), []);
  turns[0].spans.totalMs = 999; // a copy
  assert.equal(recentTurns(1)[0].spans.totalMs, 10);
  resetSummary();
  assert.equal(recentTurns().length, 0);
});
