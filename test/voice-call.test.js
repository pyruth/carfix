'use strict';

// V1's call.js driven over a real voice socket through call-conductor.js:
// keys blank, in-memory database, a fake mouth so audio is real bytes.

const test = require('node:test');
const assert = require('node:assert/strict');
const { call, bookings } = require('./helpers');
const h = require('./voice-helpers');
const { createCallConductorFactory, createCallConductor } = require('../server/voice/call-conductor');

/** A server running call.js, recording call events (call.started carries call.js's own id). */
async function callServer(options = {}, extra = {}) {
  const events = [];
  const srv = await h.voiceServer({
    createConductor: createCallConductorFactory(),
    mouth: h.fakeMouth(),
    onCallEvent: (callId, e) => events.push({ callId, ...e }),
    options,
    ...extra,
  });
  srv.events = events;
  srv.v1Of = (callId) => {
    const started = events.find((e) => e.callId === callId && e.name === 'call.started');
    return started && started.data.callId;
  };
  return srv;
}

async function desk(srv, user = 'desk-asha') {
  const d = h.connect(srv.url(h.deskToken({ sub: user })));
  await d.opened;
  d.send({ type: 'hello', v: 1 });
  await d.json('ready');
  return d;
}

/** Report every clause of a say as played, as a client does. */
const played = (c, say) => {
  for (const cl of say.clauses) {
    c.send({ type: 'played', genId: say.genId, clauseId: cl.clauseId, state: 'started', playedMs: 0 });
    c.send({ type: 'played', genId: say.genId, clauseId: cl.clauseId, state: 'ended', playedMs: 900 });
  }
};
const textOf = (say) => say.clauses.map((cl) => cl.text).join(' ');
const genOf = (bin) => bin.readUInt32LE(0);

/** A client that reports every line as played as soon as it arrives. */
const listenAll = (c) =>
  c.ws.addEventListener('message', (e) => {
    if (typeof e.data !== 'string') return;
    const m = JSON.parse(e.data);
    if (m.type === 'say') played(c, m);
  });

/** Wire messages after `ready`, as "type:detail" strings, for checking an exact order. */
const wire = (c) =>
  c.items
    .filter((it) => it.json && !['ready', 'lane', 'final', 'audio_start', 'audio_end', 'pong'].includes(it.json.type))
    .map(({ json: m }) => `${m.type}:${m.promptId || m.value || m.state || m.reason || ''}`);

test('A city we do not serve: told so, saved for the team, and the call ends not_served', async () => {
  const srv = await callServer();
  try {
    const before = bookings.notServiceableList().length;
    const c = await h.callIn(srv.url(h.customerToken({ sub: 'anon-ns' })));
    const greet = await c.json('say');
    assert.equal(greet.promptId, 'v1.greet');
    assert.equal(greet.cache, undefined);
    await c.json('audio_end', (m) => m.genId === greet.genId && m.clauseId === greet.clauses.at(-1).clauseId);
    // Told we are only in Bengaluru, asked if there is anything else; "no" ends it.
    for (const text of ['My AC is not cooling', 'Swift', 'Indira Nagar Lucknow', 'no']) c.send({ type: 'text', text });
    const ended = await c.json('ended', undefined, 5000);
    assert.deepEqual(ended, { type: 'ended', reason: 'not_served', caseRef: null });
    assert.match(textOf(c.all('say').at(-2)), /^Sorry, CarFix is only in Bengaluru for now\..*Is there anything else I can help you with\?$/);
    assert.match(textOf(c.all('say').at(-1)), /Goodbye/);
    assert.equal(bookings.notServiceableList().length, before + 1);
    const v1 = srv.v1Of(c.all('ready')[0].callId);
    assert.equal(bookings.savedCall(v1).view.status, 'not_served');
  } finally {
    await srv.close();
  }
});

test('Handoff: the desk accepts, "You\'re connected" is heard first, audio flows both ways, takeCall is marked', async () => {
  const ears = h.fakeEars();
  const srv = await callServer({}, { createEars: ears.createEars });
  try {
    const d = await desk(srv);
    const c = await h.callIn(srv.url(h.customerToken({ sub: 'anon-ho' })));
    const { callId } = await c.json('ready');
    await c.json('say');
    c.send({ type: 'text', text: 'I want to talk to a person' });
    const handoffLine = await c.json('say', (m) => m.promptId === 'v1.handoff');
    assert.ok(handoffLine.clauses.length >= 1);
    await c.json('state', (m) => m.value === 'holding');
    assert.deepEqual(await c.json('hold'), { type: 'hold', state: 'waiting', position: 1 });

    const offer = await d.json('offer');
    assert.equal(offer.kind, 'caller_asked');
    assert.equal(offer.urgent, false);
    const v1 = srv.v1Of(callId);
    assert.equal(offer.packet.callId, v1); // the packet is call.js's desk view
    assert.equal(offer.packet.status, 'handoff');

    d.send({ type: 'accept', ticketId: offer.ticketId });
    const connected = await d.json('connected');
    assert.equal(connected.ticketId, offer.ticketId);
    assert.equal(connected.callId, callId);

    // The caller hears "You're connected" before the live line opens.
    const items = c.items.map((it) => it.json || { type: 'bin', genId: genOf(it.binary) });
    await c.json('state', (m) => m.value === 'with_person');
    const after = c.items.map((it) => it.json || { type: 'bin', genId: genOf(it.binary) });
    const say = after.findIndex((m) => m.type === 'say' && m.promptId === 'connected');
    const sayMsg = after[say];
    const end = after.findIndex((m) => m.type === 'audio_end' && m.genId === sayMsg.genId);
    const open = after.findIndex((m) => m.type === 'state' && m.value === 'with_person');
    assert.ok(say > 0 && end > say && open > end, `order: say ${say}, audio_end ${end}, with_person ${open} of ${items.length}`);
    assert.equal(textOf(sayMsg), "You're connected.");

    // call.js and the saved call both show a person on the call.
    assert.ok(call.getCall(v1).agentJoinedAt);
    assert.ok(bookings.savedCall(v1).view.agentJoinedAt);

    const fromCaller = h.upFrame(40, 160, 3);
    c.sendBinary(fromCaller);
    assert.deepEqual(await d.binary(), fromCaller);
    await h.until(() => ears.made[0].frames.some((f) => f.meta.seq === 40));
    const fromDesk = h.upFrame(900, 160, 4);
    d.sendBinary(fromDesk);
    assert.deepEqual(await c.binary((b) => genOf(b) === 900), fromDesk);

    d.send({ type: 'end', ticketId: offer.ticketId });
    await d.json('call_ended');
    assert.equal((await c.json('ended')).reason, 'desk_ended');
    d.close();
  } finally {
    await srv.close();
  }
});

test('An emergency heard while waiting moves the same ticket to the front, marked urgent', async () => {
  const srv = await callServer();
  try {
    const d = await desk(srv);
    const a = await h.callIn(srv.url(h.customerToken({ sub: 'anon-a' })));
    a.send({ type: 'text', text: 'I want to talk to a person' });
    await a.json('hold');
    const b = await h.callIn(srv.url(h.customerToken({ sub: 'anon-b' })));
    const bId = (await b.json('ready')).callId;
    b.send({ type: 'text', text: 'I want to speak to a human' });
    assert.equal((await b.json('hold')).position, 2);

    b.send({ type: 'text', text: 'there is smoke coming from the bonnet' });
    assert.deepEqual(await b.json('hold', (m) => m.position === 1), { type: 'hold', state: 'waiting', position: 1 });
    assert.match(textOf(await b.json('say', (m) => m.promptId.includes('urgent_flagged'))), /urgent/);
    const queue = await d.json('queue', (m) => m.tickets[0] && m.tickets[0].urgent);
    const waiting = queue.tickets.filter((t) => t.state === 'waiting');
    assert.equal(waiting.length, 2, 'still one ticket per call');
    assert.equal(waiting[0].callId, bId);
    assert.equal(waiting[0].kind, 'emergency');
    assert.equal((await d.json('offer', (m) => m.urgent)).ticketId, waiting[0].ticketId);
    assert.equal((await a.json('hold', (m) => m.position === 2)).state, 'waiting');
    a.close();
    b.close();
    d.close();
  } finally {
    await srv.close();
  }
});

test('Fire reported while waiting: the desk gets a second offer for the same ticket, urgent, with the new packet', async () => {
  const srv = await callServer();
  try {
    const d = await desk(srv);
    const c = await h.callIn(srv.url(h.customerToken({ sub: 'anon-bonnet' })));
    const { callId } = await c.json('ready');
    c.send({ type: 'text', text: 'I want to talk to a person' });
    await c.json('hold', (m) => m.state === 'waiting');
    const first = await d.json('offer');
    assert.equal(first.urgent, false);
    assert.equal(first.kind, 'caller_asked');
    assert.equal(first.packet.urgentWhileWaiting, undefined);

    c.send({ type: 'text', text: 'the bonnet is on fire' });
    const second = await d.json('offer');
    assert.equal(second.ticketId, first.ticketId, 'the same ticket, offered again');
    assert.equal(second.urgent, true);
    assert.equal(second.kind, 'emergency');
    assert.equal(second.packet.handoffReason, 'emergency');
    assert.equal(second.packet.urgentWhileWaiting, 'the bonnet is on fire');
    // The queue list says the same.
    const list = d.all('queue').at(-1).tickets.find((t) => t.ticketId === first.ticketId);
    assert.equal(list.urgent, true);
    assert.equal(list.kind, 'emergency');
    assert.equal(list.callId, callId);
    // Saying it again changes nothing, so no third offer.
    c.send({ type: 'text', text: 'the bonnet is on fire' });
    await c.json('say', (m) => m.promptId === 'hold_reassure');
    d.send({ type: 'ping' });
    await d.json('pong');
    assert.equal(d.all('offer').length, 2);
    c.close();
    d.close();
  } finally {
    await srv.close();
  }
});

test('No desk at handoff: no "connecting you", the callback statement, the end; the desk finds a callback ticket', async () => {
  const srv = await callServer();
  try {
    const c = await h.callIn(srv.url(h.customerToken({ sub: 'anon-y' })));
    const { callId } = await c.json('ready');
    await c.json('say');
    c.send({ type: 'text', text: 'I want to talk to a person' });
    const line = await c.json('say', (m) => m.promptId === 'callback_later+goodbye');
    assert.equal(textOf(line), "Our team isn't available right now. We'll call you back on this number as soon as someone is free. Thank you for calling CarFix. Goodbye.");
    assert.deepEqual(await c.json('ended'), { type: 'ended', reason: 'callback', caseRef: null });
    // Exactly what the caller got after their words: no "connecting you", no hold, no question.
    // (The app's view of the call, `call` messages, may come between: they carry no words.)
    const heard = wire(c).filter((x) => !x.startsWith('call:'));
    assert.deepEqual(heard.slice(heard.indexOf('state:processing')), ['state:processing', 'state:speaking', 'say:callback_later+goodbye', 'state:ended', 'ended:callback']);
    const view = c.all('call').pop().view;
    assert.equal(view.status, 'handoff');
    assert.equal(view.handoffReason, 'caller_asked');
    assert.ok(!('customer' in view) && !('transcript' in view) && !('notes' in view), 'nothing private on the caller view');
    assert.equal(c.all('say').filter((m) => m.promptId === 'v1.handoff').length, 0);

    const ticket = srv.gateway.queue.list().find((t) => t.callId === callId);
    assert.equal(ticket.state, 'callback');
    assert.equal(ticket.kind, 'caller_asked');
    // The existing desk screen still lists the call (saved by track()).
    assert.equal(bookings.savedCall(srv.v1Of(callId)).view.status, 'handoff');
  } finally {
    await srv.close();
  }
});

test('No number for the caller: nothing is promised, "please call us again later", and the desk sees a missed ticket', async () => {
  const srv = await callServer();
  try {
    const c = await h.callIn(srv.url(h.customerToken({ sub: 'anon-nonum', phone: null })));
    const { callId } = await c.json('ready');
    c.send({ type: 'text', text: 'I want to talk to a person' });
    const line = await c.json('say', (m) => m.promptId === 'no_desk_sorry+goodbye');
    assert.doesNotMatch(textOf(line), /call you back/);
    assert.match(textOf(line), /Please call us again later/);
    assert.deepEqual(await c.json('ended'), { type: 'ended', reason: 'no_desk', caseRef: null });
    assert.equal(srv.gateway.queue.list().find((t) => t.callId === callId).state, 'missed');
  } finally {
    await srv.close();
  }
});

test('A signed-in customer with a number gets the callback promise even on an anonymous-looking token', async () => {
  const { customer } = require('./helpers');
  const me = customer();
  const srv = await callServer();
  try {
    const c = await h.callIn(srv.url(h.customerToken({ sub: me.customer.id, phone: null })));
    c.send({ type: 'text', text: 'I want to talk to a person' });
    await c.json('say', (m) => m.promptId === 'callback_later+goodbye');
    assert.equal((await c.json('ended')).reason, 'callback');
  } finally {
    await srv.close();
  }
});

test('An emergency with nobody at the desk: the safety line first, to the end, then the callback statement', async () => {
  const srv = await callServer();
  try {
    const c = await h.callIn(srv.url(h.customerToken({ sub: 'anon-fire' })));
    c.send({ type: 'text', text: 'my car is on fire' });
    const line = await c.json('say', (m) => m.promptId === 'safety+callback_later+goodbye');
    const texts = line.clauses.map((cl) => cl.text);
    const safetyAt = texts.findIndex((t) => /move away from the car and call 112/.test(t));
    const callbackAt = texts.findIndex((t) => /call you back/.test(t));
    assert.ok(safetyAt >= 0 && safetyAt < callbackAt, texts.join(' | '));
    assert.doesNotMatch(texts.join(' '), /connecting you/i);
    assert.equal((await c.json('ended')).reason, 'callback');
    assert.equal(srv.gateway.queue.list()[0].urgent, true);
  } finally {
    await srv.close();
  }
});

test('An emergency whose desk leaves at once hears "move away and call 112" to the end before the callback statement', async () => {
  const srv = await callServer();
  try {
    const d = await desk(srv);
    const c = await h.callIn(srv.url(h.customerToken({ sub: 'anon-fire2' })));
    c.send({ type: 'text', text: 'my car is on fire' });
    const line = await c.json('say', (m) => m.promptId === 'v1.handoff');
    assert.match(textOf(line), /move away from the car and call 112/);
    await d.json('offer');
    d.close(4000); // the only desk leaves while the safety line is still playing
    await c.json('hold', (m) => m.state === 'callback_offered');
    const early = await c.match((m) => m.type === 'say' && m.genId > line.genId, 250).catch(() => null);
    assert.equal(early, null, 'nothing replaces the safety line before it was heard');
    played(c, line);
    const statement = await c.json('say', (m) => m.promptId === 'callback_later+goodbye');
    assert.ok(statement.genId > line.genId);
    assert.equal((await c.json('ended')).reason, 'callback');
  } finally {
    await srv.close();
  }
});

test('The wait limit: after it, "sorry for the long wait, we\'ll call you back", the end, and a callback ticket', async () => {
  const { createQueue } = require('../server/voice/queue');
  const queue = createQueue({ timings: { waitingTickMs: 80, callbackAfterMs: 300 } });
  const srv = await callServer({}, { queue });
  try {
    const d = await desk(srv);
    const c = await h.callIn(srv.url(h.customerToken({ sub: 'anon-wait' })));
    listenAll(c);
    const { callId } = await c.json('ready');
    c.send({ type: 'text', text: 'I want to talk to a person' });
    await c.json('say', (m) => m.promptId === 'v1.handoff');
    assert.deepEqual(await c.json('hold'), { type: 'hold', state: 'waiting', position: 1 });
    await c.json('say', (m) => m.promptId === 'still_waiting_next');
    const statement = await c.json('say', (m) => m.promptId === 'callback_later_busy+goodbye', 3000);
    assert.match(textOf(statement), /^Sorry for the long wait\. Our team is still busy\. We'll call you back on this number/);
    assert.equal((await c.json('ended')).reason, 'callback');
    const order = wire(c);
    assert.ok(order.indexOf('hold:callback_offered') < order.indexOf('say:callback_later_busy+goodbye'), order.join(' '));
    assert.equal(c.all('say').filter((m) => m.promptId === 'callback_offer').length, 0, 'no question');
    assert.equal(queue.list().find((t) => t.callId === callId).state, 'callback');
    assert.ok((await d.json('queue', (m) => m.tickets.some((t) => t.state === 'callback'))).tickets.length >= 1);
    d.close();
  } finally {
    await srv.close();
    queue.close();
  }
});

test('The last desk leaving while two callers wait: both are told we will call back, and both tickets wait as callbacks', async () => {
  const srv = await callServer();
  try {
    const d = await desk(srv);
    const callers = [];
    for (const sub of ['anon-w1', 'anon-w2']) {
      const c = await h.callIn(srv.url(h.customerToken({ sub })));
      listenAll(c);
      c.send({ type: 'text', text: 'I want to talk to a person' });
      await c.json('hold', (m) => m.state === 'waiting');
      callers.push(c);
    }
    d.close(4000);
    for (const c of callers) {
      await c.json('hold', (m) => m.state === 'callback_offered');
      await c.json('say', (m) => m.promptId === 'callback_later+goodbye');
      assert.equal((await c.json('ended')).reason, 'callback');
    }
    const states = srv.gateway.queue.list().map((t) => t.state);
    assert.deepEqual(states, ['callback', 'callback']);
  } finally {
    await srv.close();
  }
});

test('Silence is call.js\'s own empty turn: it asks again twice, then the call ends or goes to a person', async () => {
  const srv = await callServer({ silenceMs: [40, 90, 150] }, { mouth: null });
  try {
    const c = await h.callIn(srv.url(h.customerToken({ sub: 'anon-s' })));
    const { callId } = await c.json('ready');
    played(c, await c.json('say'));
    const again1 = await c.json('say', (m) => m.promptId === 'v1.problem');
    played(c, again1);
    const again2 = await c.json('say', (m) => m.promptId === 'v1.problem' && m.genId > again1.genId);
    assert.notEqual(textOf(again2), textOf(again1), 'the second time, the question again, not the same words');
    assert.match(textOf(again2), /problem/i);
    played(c, again2);
    // Today the third silence hands over ('unsure'); soon it ends the call as 'abandoned' with a goodbye.
    const outcome = await c.match((m) => (m.type === 'state' && m.value === 'holding') || m.type === 'ended', 3000);
    const v1 = call.getCall(srv.v1Of(callId));
    if (outcome.type === 'ended') {
      assert.equal(outcome.reason, 'abandoned');
      assert.equal(v1.status, 'abandoned');
    } else {
      assert.equal(v1.status, 'handoff');
      assert.equal(v1.handoffReason, 'unsure');
    }
    assert.equal(v1.silences, 3);
    c.close();
  } finally {
    await srv.close();
  }
});

test('Hanging up mid-call marks the call.js call abandoned and saves it', async () => {
  const srv = await callServer();
  try {
    const c = await h.callIn(srv.url(h.customerToken({ sub: 'anon-hu' })));
    const { callId } = await c.json('ready');
    await c.json('say');
    c.send({ type: 'hangup' });
    await c.json('ended');
    const v1 = srv.v1Of(callId);
    assert.equal(call.getCall(v1).status, 'abandoned');
    assert.equal(bookings.savedCall(v1).view.status, 'abandoned');
  } finally {
    await srv.close();
  }
});

test('A call that may not use the paid voice today asks the socket for the browser voice, both ways', async () => {
  const actions = [];
  const fakeCall = {
    startCall: () => ({ callId: 'v1-x', lang: 'en', say: 'Hello.', speech: 'browser', voiceNotice: 'daily_limit', agent: { callId: 'v1-x', kind: 'booking', status: 'in_progress', step: 'problem', customer: null, followUps: 0 } }),
  };
  const fakeBookings = { getCustomer: () => null, publicCustomer: () => null, saveCall: () => {} };
  const c = createCallConductor({ session: { lang: 'en', direction: 'inbound' }, emit: (a) => actions.push(a), call: fakeCall, bookings: fakeBookings, rules: {} });
  await c.start();
  assert.deepEqual(actions.find((a) => a.type === 'lane'), { type: 'lane', value: 'browser-voice', reason: 'daily_limit', listen: 'client', speak: 'client' });
  assert.ok(actions.findIndex((a) => a.type === 'lane') < actions.findIndex((a) => a.type === 'say'), 'before the greeting');
});
