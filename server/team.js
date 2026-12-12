'use strict';

/**
 * The people on the service desk: CarFix's own team, not garages or mechanics.
 *
 * Each person signs in as themselves with their own staff account (email and
 * password, server/staff.js: Supabase Auth, or the built-in emails with
 * STAFF_PASSCODE when Supabase is off). Their languages, the lead flag and
 * their shift come from their `staff` row (the `profile` column); the six
 * below are the defaults for the built-in accounts and for a row with no
 * profile yet. Someone with a desk account who is not listed here joins the
 * team when they first sign in.
 *
 * Who a caller waiting for a person is offered to first (server/voice/queue.js):
 *
 *   1. Emergencies go to everyone who is free.
 *   2. Anything else goes first to one free person who speaks the caller's
 *      language, the one free longest. Nobody free who speaks it: anyone free.
 *   3. Not taken in OFFER_FIRST_MS (45 s): every free person is offered it.
 *   4. The caller hears hold music and waiting lines. Nobody on the desk, or
 *      20 minutes waiting: "we'll call you back", the call ends, and it is in
 *      the desk's callbacks list and in Needs you for whoever is free first.
 *   5. One call, one person: once someone takes it, it leaves everyone else's list.
 *
 * Who is signed in and free is kept in memory: after a restart everyone shows
 * as off the desk until their screen reconnects a moment later.
 */

const LANGUAGE_NAMES = { en: 'English', hi: 'Hindi', kn: 'Kannada', ta: 'Tamil', te: 'Telugu', ml: 'Malayalam', ur: 'Urdu' };
const LANGUAGES = Object.keys(LANGUAGE_NAMES);

const OFFER_FIRST_MS = 45 * 1000; // the best person has this long to take it before everyone free is offered it
const ONLINE_MS = 40 * 1000; // a screen that has not checked in for this long is off the desk

// The desk team. `speaks` is in the order they are best at. Each signs in as <id>@carfix.demo
// unless their staff row says otherwise (scripts/setup-staff.js makes these accounts).
const DEFAULT_ROSTER = [
  { id: 'meena', name: 'Meena', lead: true, speaks: ['ta', 'kn', 'en'], shift: 'On till 9 pm' },
  { id: 'sanjay', name: 'Sanjay', speaks: ['ta', 'te', 'en'], shift: 'On till 9 pm' },
  { id: 'anjali', name: 'Anjali', speaks: ['kn', 'hi', 'en'], shift: 'On till 6 pm' },
  { id: 'fatima', name: 'Fatima', speaks: ['hi', 'ur', 'en'], shift: 'On till 6 pm' },
  { id: 'thomas', name: 'Thomas', speaks: ['ml', 'en'], shift: 'On from 5 pm' },
  { id: 'lakshmi', name: 'Lakshmi', speaks: ['te', 'kn'], shift: 'On tomorrow, 9 am' },
].map((p) => ({ ...p, lead: Boolean(p.lead), email: `${p.id}@carfix.demo` }));

let ROSTER = [];
let BY_ID = new Map();
let BY_EMAIL = new Map();

function index() {
  BY_ID = new Map(ROSTER.map((p) => [p.id, p]));
  BY_EMAIL = new Map(ROSTER.map((p) => [p.email, p]));
}
function resetRoster() {
  ROSTER = DEFAULT_ROSTER.map((p) => ({ ...p, speaks: [...p.speaks] }));
  index();
}
resetRoster();

const getPerson = (id) => BY_ID.get(String(id || '')) || null;
const personByEmail = (email) => BY_EMAIL.get(String(email || '').trim().toLowerCase()) || null;

/** A profile from a staff row, cleaned: { speaks, lead, shift }. Unknown parts are left out. */
function cleanProfile(profile) {
  const p = profile && typeof profile === 'object' ? profile : {};
  const out = {};
  if (Array.isArray(p.speaks)) {
    const speaks = p.speaks.map((l) => String(l).trim().toLowerCase()).filter((l) => LANGUAGES.includes(l));
    if (speaks.length) out.speaks = [...new Set(speaks)].slice(0, 7);
  }
  if (typeof p.lead === 'boolean') out.lead = p.lead;
  if (typeof p.shift === 'string' && p.shift.trim()) out.shift = p.shift.trim().slice(0, 60);
  return out;
}

/**
 * The person a signed-in staff member is on the desk, or null for a mechanic.
 *   who: { email, role, displayName, profile } from staff.verify / staff.login
 * Their staff row's profile wins over the defaults; a desk account not on the
 * list joins the team (id from the email, English only until the row says more).
 */
function personFor(who) {
  if (!who || who.role !== 'desk' || !who.email) return null;
  const email = String(who.email).trim().toLowerCase();
  const profile = cleanProfile(who.profile);
  let p = personByEmail(email);
  if (!p) {
    const base = email.split('@')[0].replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'desk';
    let id = base;
    for (let n = 2; BY_ID.has(id); n++) id = `${base}-${n}`;
    p = { id, name: who.displayName || base.charAt(0).toUpperCase() + base.slice(1), lead: false, speaks: ['en'], shift: null, email };
    ROSTER.push(p);
    index();
  }
  if (who.displayName && who.displayName !== p.name) p.name = String(who.displayName).slice(0, 40);
  if (profile.speaks) p.speaks = profile.speaks;
  if ('lead' in profile) p.lead = profile.lead;
  if (profile.shift) p.shift = profile.shift;
  return p;
}

/* ---------- who is free ---------- */

const presence = new Map(); // id -> { status, seenAt, streams, freeSince, awayUntil }

function entry(id) {
  if (!presence.has(id)) presence.set(id, { status: 'off', seenAt: 0, streams: 0, freeSince: Date.now(), awayUntil: null });
  return presence.get(id);
}

/** On the desk now: `available` true to take calls straight away. */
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

/** A desk screen checked in (any desk request with the person's sign-in). */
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
      email: p.email,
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

/* ---------- who a caller waiting for a person is offered to ---------- */

/**
 * The person (or people) to offer a waiting caller to first.
 *   lang     the caller's language id
 *   urgent   an emergency: everyone free
 *   free     people who are free now (team() entries with state 'free')
 *   -> { ids: [person ids], why }   ids empty: nobody is free
 */
function firstChoice({ lang, urgent = false }, free) {
  const byWait = [...free].sort((a, b) => (a.since || 0) - (b.since || 0));
  const langName = LANGUAGE_NAMES[lang] || 'their language';
  if (urgent) return { ids: byWait.map((p) => p.id), why: 'Emergencies go to everyone who is free. The first to take it gets it.' };
  const best = byWait.find((p) => p.speaks.includes(lang)) || null;
  if (best) return { ids: [best.id], why: `${best.name} speaks ${langName} and has been free the longest.` };
  if (byWait.length) return { ids: byWait.map((p) => p.id), why: `Nobody free speaks ${langName}, so it goes to everyone who is free.` };
  return { ids: [], why: 'Nobody is free right now.' };
}

/**
 * For the voice queue: which of the free desk sockets (keyed by the person's
 * email) gets a waiting caller first. Returns the emails to offer it to, or
 * null for "every free desk" (an emergency, someone not on the team, nobody
 * who speaks it, or the first 45 seconds are over).
 */
function preferDesks(ticket, freeDeskIds, now = Date.now()) {
  if (!ticket || ticket.urgent) return null;
  if (Number.isFinite(ticket.waitedMs) && ticket.waitedMs >= OFFER_FIRST_MS) return null;
  const people = team([], now);
  const free = freeDeskIds
    .map((email) => personByEmail(email))
    .filter(Boolean)
    .map((p) => people.find((x) => x.id === p.id))
    .filter((p) => p && p.state !== 'away');
  const choice = firstChoice({ lang: ticket.lang, urgent: false }, free);
  if (choice.ids.length !== 1) return null;
  const p = getPerson(choice.ids[0]);
  return p ? [p.email] : null;
}

/**
 * Where a handed-over call stands in Needs you, and whose screen it rings.
 *
 *   call   { callId, handoffReason, languageId, handedAt, takenBy, passedTo, desk }
 *   people the result of team()
 *   ticket the voice queue's ticket for this call, if it went through the socket:
 *          { state: waiting | connected | callback | missed | ended | cancelled, waitedMs, deskUser }
 *   -> { stage, ringing: [ids], deadline, why }
 *        stage: ringing   the caller is on hold, waiting for a person (hold music)
 *               ring_back we told them we'll call them back: ring them
 *               taken | closed
 *        deadline: when the caller on hold is told we'll call back (20 minutes), or null
 */
function route(call, people, now = Date.now(), { ticket = null, holdMaxMs = 20 * 60 * 1000 } = {}) {
  if (call.desk && call.desk.outcome) return { stage: 'closed', ringing: [], deadline: null, why: '' };
  if (call.takenBy) return { stage: 'taken', ringing: [], deadline: null, why: '' };
  if (ticket && ticket.state === 'connected') return { stage: 'taken', ringing: [], deadline: null, why: '' };
  const handed = call.handedAt || now;
  const free = people.filter((p) => p.state === 'free');
  const urgent = call.handoffReason === 'emergency';
  const onHold = Boolean(ticket && ticket.state === 'waiting');

  // Passed to a teammate: it rings them first.
  const passed = call.passedTo && people.find((p) => p.id === call.passedTo.id);
  if (passed && passed.state !== 'off') {
    return { stage: onHold ? 'ringing' : 'ring_back', ringing: [passed.id], deadline: onHold ? handed + holdMaxMs : null, why: `${call.passedTo.by} passed it to ${passed.name}.` };
  }
  const waited = onHold ? (Number.isFinite(ticket.waitedMs) ? ticket.waitedMs : now - handed) : 0;
  let choice = firstChoice({ lang: call.languageId, urgent }, free);
  if (onHold && !urgent && waited >= OFFER_FIRST_MS && free.length > choice.ids.length) {
    choice = { ids: free.map((p) => p.id), why: `Not taken in ${OFFER_FIRST_MS / 1000} seconds, so it goes to everyone who is free.` };
  }
  if (onHold) return { stage: 'ringing', ringing: choice.ids, deadline: handed + holdMaxMs, why: choice.why };
  return {
    stage: 'ring_back',
    ringing: choice.ids,
    deadline: null,
    why: `${ticket ? 'Nobody took the call in time, so' : 'The call ended before a person took it, so'} the caller was told we'll call them back. ${choice.why}`,
  };
}

module.exports = {
  get ROSTER() {
    return ROSTER;
  },
  DEFAULT_ROSTER,
  LANGUAGE_NAMES,
  OFFER_FIRST_MS,
  getPerson,
  personByEmail,
  personFor,
  cleanProfile,
  signIn,
  signOut,
  setStatus,
  seen,
  streamOpened,
  streamClosed,
  callFinished,
  team,
  firstChoice,
  preferDesks,
  route,
  _reset: () => {
    presence.clear();
    resetRoster();
  },
};
