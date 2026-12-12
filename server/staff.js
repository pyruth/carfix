'use strict';

/**
 * The people on the service desk: CarFix's own team, not garages or mechanics.
 *
 * Each person signs in as themselves (with the team passcode), says whether
 * they are free, and handed-over calls ring the right person:
 *
 *   1. Emergencies ring everyone who is free.
 *   2. Anything else rings one free person who speaks the caller's language,
 *      the one free longest. Nobody free who speaks it: anyone free.
 *   3. Not taken in 45 seconds: the caller is told a person will ring back
 *      within 15 minutes, and the call waits in "Needs you" for whoever is
 *      free first. At 15 minutes it turns red and rings everyone.
 *   4. One call, one person: once someone takes it, it leaves everyone
 *      else's list.
 *
 * Who is signed in and free is kept in memory: a restart signs nobody out
 * (the sign-in pass is checked, not stored), but everyone shows as off the
 * desk until their screen reconnects a moment later.
 */

const crypto = require('node:crypto');
const config = require('./config');

const RING_MS = 45 * 1000; // the caller's app waits this long before promising a ring back
const RING_BACK_MS = 15 * 60 * 1000;
const ONLINE_MS = 40 * 1000; // a screen that has not checked in for this long is off the desk

const LANGUAGE_NAMES = { en: 'English', hi: 'Hindi', kn: 'Kannada', ta: 'Tamil', te: 'Telugu', ml: 'Malayalam', ur: 'Urdu' };

// The desk team. `speaks` is in the order they are best at.
const ROSTER = [
  { id: 'meena', name: 'Meena', lead: true, speaks: ['ta', 'kn', 'en'], shift: 'On till 9 pm' },
  { id: 'sanjay', name: 'Sanjay', speaks: ['ta', 'te', 'en'], shift: 'On till 9 pm' },
  { id: 'anjali', name: 'Anjali', speaks: ['kn', 'hi', 'en'], shift: 'On till 6 pm' },
  { id: 'fatima', name: 'Fatima', speaks: ['hi', 'ur', 'en'], shift: 'On till 6 pm' },
  { id: 'thomas', name: 'Thomas', speaks: ['ml', 'en'], shift: 'On from 5 pm' },
  { id: 'lakshmi', name: 'Lakshmi', speaks: ['te', 'kn'], shift: 'On tomorrow, 9 am' },
];
const BY_ID = new Map(ROSTER.map((p) => [p.id, p]));

const getPerson = (id) => BY_ID.get(String(id || '')) || null;

/* ---------- signing in ---------- */

// The pass is "<id>.<signature>": nothing to store, and it stops working if
// the team passcode changes.
const secret = () => `carfix-desk|${config.staffPasscode || 'open'}`;
const sign = (id) => crypto.createHmac('sha256', secret()).update(id).digest('base64url').slice(0, 32);

function passFor(id) {
  return getPerson(id) ? `${id}.${sign(id)}` : null;
}

/** The person a sign-in pass belongs to, or null. */
function personFromPass(pass) {
  const [id, sig] = String(pass || '').split('.');
  const p = getPerson(id);
  if (!p || !sig) return null;
  const want = Buffer.from(sign(id));
  const given = Buffer.from(sig);
  return want.length === given.length && crypto.timingSafeEqual(want, given) ? p : null;
}

/* ---------- who is free ---------- */

const presence = new Map(); // id -> { status, seenAt, streams, freeSince, awayUntil }

function entry(id) {
  if (!presence.has(id)) presence.set(id, { status: 'off', seenAt: 0, streams: 0, freeSince: Date.now(), awayUntil: null });
  return presence.get(id);
}

/** Signed in now: `available` true to take calls straight away. */
function signIn(id, available = true) {
  const e = entry(id);
  e.status = available ? 'available' : 'away';
  e.seenAt = Date.now();
  e.freeSince = Date.now();
  e.awayUntil = null;
}

function signOut(id) {
  const e = entry(id);
  e.status = 'off';
  e.seenAt = 0;
}

/** available | away. Away can say when they are back ("back 2:30 pm"). */
function setStatus(id, status, awayUntil = null) {
  const e = entry(id);
  if (status === 'available' && e.status !== 'available') e.freeSince = Date.now();
  e.status = status === 'away' ? 'away' : 'available';
  e.awayUntil = e.status === 'away' && Number.isFinite(awayUntil) ? awayUntil : null;
  e.seenAt = Date.now();
}

/** A desk screen checked in (any request with the person's pass). */
function seen(id) {
  const e = entry(id);
  if (e.status === 'off') e.status = 'available';
  e.seenAt = Date.now();
}

/** A desk screen's live stream opened or closed. */
function streamOpened(id) {
  entry(id).streams += 1;
  seen(id);
}
function streamClosed(id) {
  const e = entry(id);
  e.streams = Math.max(0, e.streams - 1);
  e.seenAt = Date.now();
}

/** Someone came off a call: they are the freshest, so last in line for the next one. */
function callFinished(id) {
  entry(id).freeSince = Date.now();
}

/**
 * Everyone on the team and where they are now. `openCalls` are calls taken
 * and not finished yet: { takenBy: {id}, callId, caller, job, takenAt }.
 */
function team(openCalls = [], now = Date.now()) {
  return ROSTER.map((p) => {
    const e = entry(p.id);
    const online = e.status !== 'off' && (e.streams > 0 || now - e.seenAt < ONLINE_MS);
    const call = openCalls.find((c) => c.takenBy && c.takenBy.id === p.id) || null;
    const state = !online ? 'off' : call ? 'call' : e.status === 'away' ? 'away' : 'free';
    return {
      id: p.id,
      name: p.name,
      lead: Boolean(p.lead),
      speaks: p.speaks,
      speaksNames: p.speaks.map((l) => LANGUAGE_NAMES[l] || l),
      shift: p.shift,
      state, // free | call | away | off
      since: state === 'free' ? e.freeSince : state === 'call' ? call.takenAt : null,
      awayUntil: state === 'away' ? e.awayUntil : null,
      onCall: call ? { callId: call.callId, caller: call.caller, job: call.job } : null,
    };
  });
}

/* ---------- who a handed-over call rings ---------- */

/**
 * Where a handed-over call stands, and whose screen it rings.
 *
 *   call   { callId, handoffReason, languageId, handedAt, takenBy, passedTo, desk }
 *   people the result of team()
 *   -> { stage, ringing: [ids], deadline, why }
 *        stage: ringing | ring_back | overdue | taken | closed
 */
function route(call, people, now = Date.now()) {
  if (call.desk && call.desk.outcome) return { stage: 'closed', ringing: [], deadline: null, why: '' };
  if (call.takenBy) return { stage: 'taken', ringing: [], deadline: null, why: '' };
  const handed = call.handedAt || now;
  const deadline = handed + RING_BACK_MS;
  const free = people.filter((p) => p.state === 'free').sort((a, b) => (a.since || 0) - (b.since || 0));
  const lang = call.languageId;
  const langName = LANGUAGE_NAMES[lang] || 'their language';
  const speaksIt = free.filter((p) => p.speaks.includes(lang));
  const online = people.filter((p) => p.state !== 'off');

  if (now >= deadline) {
    return { stage: 'overdue', ringing: online.map((p) => p.id), deadline, why: 'Past the 15 minutes the caller was promised, so it rings everyone.' };
  }
  if (call.handoffReason === 'emergency') {
    const ring = (free.length ? free : online).map((p) => p.id);
    return { stage: now - handed < RING_MS ? 'ringing' : 'ring_back', ringing: ring, deadline, why: 'Emergencies ring everyone who is free. The first to take it gets it.' };
  }
  // Passed to a teammate: it rings them first, for a fresh 45 seconds.
  const passed = call.passedTo && people.find((p) => p.id === call.passedTo.id);
  if (passed && passed.state !== 'off' && now - call.passedTo.at < RING_MS) {
    return { stage: 'ringing', ringing: [passed.id], deadline, why: `${call.passedTo.by} passed it to ${passed.name}.` };
  }
  const best = speaksIt[0] || null;
  const ringing = best ? [best.id] : free.map((p) => p.id);
  const why = best
    ? `${best.name} speaks ${langName} and has been free the longest.`
    : free.length
      ? `Nobody free speaks ${langName}, so it rings everyone who is free.`
      : 'Nobody is free right now.';
  return { stage: now - handed < RING_MS ? 'ringing' : 'ring_back', ringing, deadline, why };
}

module.exports = {
  ROSTER,
  LANGUAGE_NAMES,
  RING_MS,
  RING_BACK_MS,
  getPerson,
  passFor,
  personFromPass,
  signIn,
  signOut,
  setStatus,
  seen,
  streamOpened,
  streamClosed,
  callFinished,
  team,
  route,
  _reset: () => presence.clear(),
};
