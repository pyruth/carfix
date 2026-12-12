'use strict';

/**
 * The service-desk queue: callers waiting for a person.
 *
 * A pure state machine with an injected clock, so tests can run minutes of
 * waiting in an instant. Emergencies (urgent tickets) go first; otherwise
 * first come, first served. One desk user is on one call at a time.
 *
 *   const q = createQueue({ clock, timings: { waitingTickMs, callbackAfterMs } });
 *   q.enqueue(ticket, listener)   -> { ticketId, position, desksOnline }
 *        ticket: { kind, urgent, lang, packet, callId }
 *   q.deskOnline(deskId)          q.deskOffline(deskId)
 *   q.accept(ticketId, deskId)    -> { ok: true, ticket } or { ok: false, error }
 *   q.end(ticketId)               the person finished the call
 *   q.abandon(ticketId)           the caller hung up (a waiting ticket stays, as missed)
 *   q.cancel(ticketId, reason)    the caller chose a callback ('callback'), or no longer needs a person
 *   q.requeue(ticketId)           the live line to the desk failed: back to the queue, in its old place
 *   q.update(ticketId, {kind, urgent, packet})   a newer handoff for the same call (urgent moves it up)
 *   q.list()                      tickets for the desk screen
 *   q.get(ticketId)               one ticket, with its packet, callId and version (bumped by update)
 *   q.offerFor(deskId)            the ticket to offer a free desk, or null
 *
 * Who is offered a waiting caller first: `prefer(ticketView, freeDeskIds)`
 * returns the desk ids to offer it to (server/team.js: the free person who
 * speaks the caller's language), or null for every free desk. Other free
 * desks see it once `offerFirstMs` (45 s) has passed; a change is
 * announced then, so their screens are offered it.
 *   q.subscribe(fn)               fn() after any change; returns an unsubscribe function
 *   q.close()                     stop every timer
 *
 * Events to a ticket's listener (they match conductor.onQueue):
 *   { type: 'position', position }                      the caller moved in the line
 *   { type: 'waiting', position, reason? }              every 20 s, and with reason 'desk_lost' after a requeue
 *   { type: 'callback_offer', reason: 'timeout'|'no_desk' }   time to tell the caller we will call back:
 *        after callbackAfterMs (20 minutes) of waiting, or when no desk is online (at enqueue, or
 *        when the last desk goes offline). The name is kept from when this was a question.
 *   { type: 'connected', deskUser }
 *   { type: 'desk_ended' }
 *
 * The no-desk offer at enqueue comes on the next microtask, after enqueue has
 * returned, so the caller already knows its ticketId.
 */

const crypto = require('node:crypto');

const realClock = { now: () => Date.now(), setTimeout, clearTimeout };

// A waiting line every 20 s; after 20 minutes the caller is told we will call back.
const DEFAULT_TIMINGS = { waitingTickMs: 20_000, callbackAfterMs: 20 * 60_000 };
const OFFER_FIRST_MS = 45_000; // with `prefer`: how long the first choice has the caller to themselves
const KEEP_CLOSED = 100; // missed and finished tickets kept for the desk screen

/**
 * Hold timings from the environment: CARFIX_HOLD_MAX_MIN (the wait limit, in
 * minutes, default 20) and CARFIX_HOLD_TICK_SEC (the waiting line, in seconds,
 * default 20). A value that is not a positive number keeps the default.
 */
function holdTimingsFromEnv(env = process.env) {
  const positive = (name) => {
    const n = Number(String(env[name] ?? '').trim() || NaN);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const maxMin = positive('CARFIX_HOLD_MAX_MIN');
  const tickSec = positive('CARFIX_HOLD_TICK_SEC');
  return {
    callbackAfterMs: maxMin ? Math.round(maxMin * 60_000) : DEFAULT_TIMINGS.callbackAfterMs,
    waitingTickMs: tickSec ? Math.round(tickSec * 1000) : DEFAULT_TIMINGS.waitingTickMs,
  };
}

function createQueue({ clock = realClock, timings = {}, keepClosed = KEEP_CLOSED, prefer = null, offerFirstMs = OFFER_FIRST_MS } = {}) {
  const t = { ...DEFAULT_TIMINGS, ...timings };
  const tickets = new Map(); // ticketId -> ticket, open and recently closed
  const closedOrder = [];
  const desks = new Map(); // deskId -> { ticketId }
  const watchers = new Set();
  let seq = 0;

  /* ---------- helpers ---------- */

  const now = () => clock.now();
  const waiting = () =>
    [...tickets.values()].filter((k) => k.state === 'waiting').sort((a, b) => b.urgent - a.urgent || a.seq - b.seq);
  const positionOf = (ticket) => waiting().indexOf(ticket) + 1 || null;
  const anyDesk = () => desks.size > 0;

  function emit(ticket, event) {
    if (!ticket.listener) return;
    try {
      ticket.listener(event);
    } catch (err) {
      console.error('[queue] a ticket listener failed:', err);
    }
  }

  function changed() {
    for (const fn of watchers) {
      try {
        fn();
      } catch (err) {
        console.error('[queue] a watcher failed:', err);
      }
    }
  }

  /** Tell every waiting caller whose place in the line moved. */
  function announcePositions() {
    waiting().forEach((ticket, i) => {
      if (ticket.position !== i + 1) {
        ticket.position = i + 1;
        emit(ticket, { type: 'position', position: ticket.position });
      }
    });
  }

  function offerCallback(ticket, reason) {
    if (ticket.state !== 'waiting') return;
    if (reason === 'no_desk') {
      if (ticket.noDeskOffered || anyDesk()) return;
      ticket.noDeskOffered = true;
    }
    emit(ticket, { type: 'callback_offer', reason });
  }

  function startTimers(ticket) {
    stopTimers(ticket);
    const tick = () => {
      ticket.tickTimer = clock.setTimeout(tick, t.waitingTickMs);
      emit(ticket, { type: 'waiting', position: positionOf(ticket) });
    };
    ticket.tickTimer = clock.setTimeout(tick, t.waitingTickMs);
    // The first-choice window ends: the other free desks are offered it too.
    const firstLeft = ticket.createdAt + offerFirstMs - now();
    if (prefer && firstLeft > 0) ticket.firstTimer = clock.setTimeout(() => {
      ticket.firstTimer = null;
      changed();
    }, firstLeft);
    if (!ticket.timeoutOffered) {
      const left = Math.max(0, ticket.createdAt + t.callbackAfterMs - now());
      ticket.offerTimer = clock.setTimeout(() => {
        ticket.timeoutOffered = true;
        offerCallback(ticket, 'timeout');
      }, left);
    }
  }

  function stopTimers(ticket) {
    if (ticket.tickTimer) clock.clearTimeout(ticket.tickTimer);
    if (ticket.offerTimer) clock.clearTimeout(ticket.offerTimer);
    if (ticket.firstTimer) clock.clearTimeout(ticket.firstTimer);
    ticket.tickTimer = ticket.offerTimer = ticket.firstTimer = null;
  }

  function freeDesk(ticket) {
    const desk = ticket.deskId && desks.get(ticket.deskId);
    if (desk && desk.ticketId === ticket.ticketId) desk.ticketId = null;
  }

  function close(ticket, state, reason) {
    stopTimers(ticket);
    freeDesk(ticket);
    ticket.state = state;
    ticket.reason = reason || null;
    ticket.closedAt = now();
    ticket.position = null;
    closedOrder.push(ticket.ticketId);
    while (closedOrder.length > keepClosed) tickets.delete(closedOrder.shift());
  }

  /** What the desk screen sees. The packet only travels with an offer. */
  function view(ticket) {
    const until = ticket.connectedAt || ticket.closedAt || now();
    return {
      ticketId: ticket.ticketId,
      kind: ticket.kind,
      urgent: ticket.urgent,
      lang: ticket.lang,
      state: ticket.state,
      position: ticket.state === 'waiting' ? positionOf(ticket) : null,
      waitedMs: Math.max(0, until - ticket.createdAt),
      deskUser: ticket.deskId || null,
      callId: ticket.callId,
    };
  }

  const fail = (error) => ({ ok: false, error });

  /* ---------- the queue ---------- */

  function enqueue(input = {}, listener = null) {
    const ticket = {
      ticketId: `tk_${crypto.randomBytes(6).toString('hex')}`,
      seq: ++seq,
      kind: String(input.kind || 'unsure').slice(0, 32),
      urgent: Boolean(input.urgent),
      lang: input.lang || null,
      packet: input.packet || {},
      callId: input.callId || null,
      state: 'waiting',
      createdAt: now(),
      position: null,
      deskId: null,
      version: 1, // goes up when an update changes what the desk was offered
      listener,
    };
    tickets.set(ticket.ticketId, ticket);
    ticket.position = positionOf(ticket);
    startTimers(ticket);
    announcePositions(); // an urgent ticket moves the others back
    if (!anyDesk()) queueMicrotask(() => offerCallback(ticket, 'no_desk'));
    changed();
    return { ticketId: ticket.ticketId, position: ticket.position, desksOnline: desks.size };
  }

  function deskOnline(deskId) {
    if (!deskId || desks.has(deskId)) return;
    desks.set(deskId, { ticketId: null });
    for (const ticket of tickets.values()) ticket.noDeskOffered = false;
    changed();
  }

  /** A desk signs out or drops off. A call it was on goes back to the queue. */
  function deskOffline(deskId) {
    const desk = desks.get(deskId);
    if (!desk) return;
    if (desk.ticketId) requeue(desk.ticketId);
    desks.delete(deskId);
    if (!anyDesk()) for (const ticket of waiting()) offerCallback(ticket, 'no_desk');
    changed();
  }

  function accept(ticketId, deskId) {
    const ticket = tickets.get(ticketId);
    if (!ticket) return fail('no_such_ticket');
    const desk = desks.get(deskId);
    if (!desk) return fail('desk_offline');
    if (desk.ticketId) return fail('desk_busy');
    if (ticket.state !== 'waiting') return fail('not_waiting');
    stopTimers(ticket);
    ticket.state = 'connected';
    ticket.deskId = deskId;
    ticket.connectedAt = now();
    ticket.position = null;
    desk.ticketId = ticketId;
    emit(ticket, { type: 'connected', deskUser: deskId });
    announcePositions();
    changed();
    return { ok: true, ticket: view(ticket) };
  }

  function end(ticketId) {
    const ticket = tickets.get(ticketId);
    if (!ticket) return fail('no_such_ticket');
    if (ticket.state !== 'connected') return fail('not_connected');
    close(ticket, 'ended', 'desk_ended');
    emit(ticket, { type: 'desk_ended' });
    changed();
    return { ok: true, ticket: view(ticket) };
  }

  function abandon(ticketId) {
    const ticket = tickets.get(ticketId);
    if (!ticket) return fail('no_such_ticket');
    if (ticket.state === 'waiting') close(ticket, 'missed', 'caller_left');
    else if (ticket.state === 'connected') close(ticket, 'ended', 'caller_left');
    else return fail('closed');
    announcePositions();
    changed();
    return { ok: true, ticket: view(ticket) };
  }

  function cancel(ticketId, reason = 'callback') {
    const ticket = tickets.get(ticketId);
    if (!ticket) return fail('no_such_ticket');
    if (ticket.state !== 'waiting') return fail('not_waiting');
    close(ticket, reason === 'callback' ? 'callback' : 'cancelled', reason);
    announcePositions();
    changed();
    return { ok: true, ticket: view(ticket) };
  }

  function requeue(ticketId) {
    const ticket = tickets.get(ticketId);
    if (!ticket) return fail('no_such_ticket');
    if (ticket.state !== 'connected') return fail('not_connected');
    freeDesk(ticket);
    ticket.state = 'waiting';
    ticket.deskId = null;
    ticket.connectedAt = null;
    startTimers(ticket);
    ticket.position = positionOf(ticket);
    emit(ticket, { type: 'waiting', position: ticket.position, reason: 'desk_lost' });
    announcePositions();
    changed();
    return { ok: true, ticket: view(ticket) };
  }

  /**
   * A newer handoff for the same call: a fuller packet, another kind, or an
   * emergency heard while waiting. Urgency only goes up; an urgent ticket moves
   * ahead of every caller who is not urgent.
   */
  function update(ticketId, { kind, urgent, packet } = {}) {
    const ticket = tickets.get(ticketId);
    if (!ticket) return fail('no_such_ticket');
    if (ticket.state !== 'waiting' && ticket.state !== 'connected') return fail('closed');
    const before = { kind: ticket.kind, urgent: ticket.urgent, packet: ticket.packet };
    if (typeof kind === 'string' && kind) ticket.kind = kind.slice(0, 32);
    if (packet && typeof packet === 'object') ticket.packet = packet;
    const promoted = Boolean(urgent) && !ticket.urgent;
    if (promoted) ticket.urgent = true;
    if (ticket.kind !== before.kind || ticket.urgent !== before.urgent || ticket.packet !== before.packet) ticket.version += 1;
    announcePositions();
    changed();
    return { ok: true, promoted, ticket: view(ticket) };
  }

  /** Waiting tickets in order, then calls in progress, then the latest closed ones. */
  function list() {
    const open = waiting();
    const live = [...tickets.values()].filter((k) => k.state === 'connected');
    const closed = closedOrder.map((id) => tickets.get(id)).filter(Boolean).reverse();
    return [...open, ...live, ...closed].map(view);
  }

  function get(ticketId) {
    const ticket = tickets.get(ticketId);
    return ticket ? { ...view(ticket), packet: ticket.packet, version: ticket.version } : null;
  }

  function offerFor(deskId) {
    const desk = desks.get(deskId);
    if (!desk || desk.ticketId) return null;
    const line = waiting();
    if (!prefer) return line[0] ? get(line[0].ticketId) : null;
    const free = [...desks].filter(([, d]) => !d.ticketId).map(([id]) => id);
    for (const ticket of line) {
      let first = null;
      try {
        first = prefer(view(ticket), free);
      } catch (err) {
        console.error('[queue] choosing a desk failed:', err);
      }
      // Offered here unless it goes first to someone else who is free right now.
      if (!Array.isArray(first) || !first.length || first.includes(deskId) || !first.some((id) => free.includes(id))) return get(ticket.ticketId);
    }
    return null;
  }

  function subscribe(fn) {
    watchers.add(fn);
    return () => watchers.delete(fn);
  }

  function closeAll() {
    for (const ticket of tickets.values()) stopTimers(ticket);
    watchers.clear();
  }

  return {
    enqueue,
    deskOnline,
    deskOffline,
    accept,
    end,
    abandon,
    cancel,
    requeue,
    update,
    list,
    get,
    offerFor,
    subscribe,
    desksOnline: () => desks.size,
    timings: { ...t },
    close: closeAll,
  };
}

module.exports = { createQueue, holdTimingsFromEnv, DEFAULT_TIMINGS };
