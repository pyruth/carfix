'use strict';

/**
 * Web server. Plain Node, one small dependency (the Claude SDK).
 *
 * Three screens: the customer app (/), the service desk (/desk) and the
 * mechanic app (/mechanic). docs/CONTRACT.md lists what the voice engine uses.
 *
 *   GET  /api/health                 {ok, claude, voice, data}: 'on' when that engine works;
 *                                    data: {store: supabase | sqlite, inSync, pending, failedWrites}
 *   GET  /api/config                 brand, languages, cities, which brain and voice are on
 *
 * The customer (header x-customer-token, from sign-up)
 *   POST /api/me                     {phone?, name?, city?, otherCity?} -> {customer, token}: the app asks for the
 *                                    number first; the same number signs back in to the same account
 *   GET  /api/me                     the customer, their bookings and past calls (the same on every
 *                                    device signed in with the same number)
 *   POST /api/me/details             {phone?, name?}: change the name (or add a number to an account made without one)
 *   GET  /api/me/events?token=       live updates (server-sent events), and reminder rings
 *   GET  /api/me/bookings/:id/times  free visit windows: ?from=YYYY-MM-DD&days=7
 *   POST /api/me/bookings/:id/spot   {address?, landmark?, lat?, lng?}
 *   POST /api/me/bookings/:id/time   {date, startHour}
 *   POST /api/me/bookings/:id/cancel
 *   POST /api/me/bookings/:id/decision {decision: approve | decline}  the mechanic's final price
 *   POST /api/me/rings/:id/decline   a reminder call they did not take
 *   POST /api/me/bookings/:id/talk   "Talk to the desk" (a final price far above the range): the desk calls back
 *   GET  /api/me/next-slots?count=3&day=&part=   the next free windows in the customer's city (held by nobody)
 *
 * The call
 *   POST /api/call/start             {lang, ringId?}        -> greeting (a reminder call when ringId is given)
 *   POST /api/call/stt?callId=       16 kHz WAV audio       -> {text, lang}
 *   POST /api/call/turn              {callId, text}         -> next reply
 *   GET  /api/call/speech?callId=&n= the reply as MP3 audio
 *   POST /api/call/hangup            {callId}
 *   GET  /api/call/status?callId=    whether a person has joined a handed-over call
 *
 * Staff sign-in (server/staff.js): email and password through Supabase Auth, for
 * every desk person and every mechanic. Then header x-staff-token (or ?staff_token=
 * for live updates). The desk sees everything; a mechanic only their own jobs.
 * Without Supabase, the built-in emails take STAFF_PASSCODE as the password, and
 * x-staff-pass (STAFF_PASSCODE) still works for screens that need no person.
 *   POST /api/staff/login            {email, password}      -> {role, mechanicId, displayName, person?, token, expiresAt, refreshToken}
 *   POST /api/staff/refresh          {refreshToken}         -> the same, with a fresh token
 *   POST /api/staff/logout
 *   GET  /api/staff/me               who the token belongs to (a desk person: person {id, name, lead, speaks})
 *
 * The desk team (server/team.js): each desk person is their own staff account.
 *   GET  /api/desk/people            the team: names, languages, who is free
 *   POST /api/desk/signin            {available}            on the desk now (after /api/staff/login)
 *   POST /api/desk/status            {status: available | away, awayUntil?}
 *   POST /api/desk/signout           off the desk (the sign-in stays)
 *
 * The desk
 *   GET  /api/desk                   calls (each handed-over one with who it goes to), bookings, the team,
 *                                    callbacks, settings, holds, numbers
 *   GET  /api/desk/events?staff_token=  live updates
 *   POST /api/desk/take              {callId}               take a handed-over call: you ring the caller
 *   POST /api/desk/pass              {callId, to}           give it to a teammate instead
 *   POST /api/desk/release           {callId}               put it back, untaken
 *   POST /api/desk/close             {callId, outcome, note} finished without a booking
 *   GET  /api/desk/areas?q=&city=    our areas matching what the caller said
 *   GET  /api/desk/times?city=&area=&zone=&from=&days=   windows, and the mechanic the assistant would pick
 *   GET  /api/desk/choices?city=&area=&zone=&date=&hour=&booking= every free mechanic for one window
 *   GET  /api/desk/estimate?codes=&segment=&city=        the price range the caller hears
 *   POST /api/desk/book              {callId, codes, car, city, area, spot, note, date, startHour, mechanicId, phone?}
 *   POST /api/desk/teach             {alias, area, city}    a place name for the assistant; a lead approves it
 *   POST /api/desk/aliases           {key, approve}         (desk leads)
 *   POST /api/desk/reassign          {bookingId, mechanicId}  a mechanic can't make it: give it to another
 *   POST /api/desk/reschedule        {bookingId, date, startHour}
 *   GET  /api/desk/analytics?range=  today | week | month
 *   GET  /api/desk/ai                spend and tokens today
 *   GET  /api/desk/routing           who answers each step, and how long it takes
 *   POST /api/desk/remind            {bookingId}            ring the customer's app: the reminder call
 *   POST /api/desk/cancel            {bookingId}
 *   POST /api/desk/bookings/:id/desk-request-done           the desk called back a customer who pressed "Talk to the desk"
 *   GET  /api/desk/settings          {settings: {minNoticeMinutes, updatedAt, updatedBy}}
 *   PUT  /api/desk/settings          {minNoticeMinutes} (0 to 1440): applies at once, announced live (POST works too)
 *   GET  /api/desk/callbacks         {callbacks, waiting}: callers kept as a callback by the voice queue, and who waits now
 *   POST /api/desk/callbacks/:ticketId/done
 *   GET  /api/desk/holds             windows held on calls right now
 *   GET  /api/mechanics?city=        the mechanics, with their open jobs
 *
 * A mechanic (their own id only)
 *   GET  /api/mechanic/:id/jobs      one mechanic's jobs (the desk may look too)
 *   GET  /api/mechanic/:id/events?staff_token=
 *   POST /api/mechanic/:id/jobs/:bookingId/accept       {accept: true | false, reason?}  false: "I can't make it",
 *                                    back to the desk to reassign (within 3 hours of the visit: urgent, customer told)
 *   POST /api/mechanic/:id/jobs/:bookingId/status       {status: on_the_way | arrived | done}
 *   POST /api/mechanic/:id/jobs/:bookingId/final-quote  {items: [{label, amount}], reason?}  over 25% above the range
 *                                    needs a reason: else 400 {code: 'reason_needed', limit}
 *   POST /api/mechanic/:id/jobs/:bookingId/not-here     {note?}  customer not there: the booking becomes "missed"
 *
 * On demand (server/ondemand/, contract in contracts/ondemand.md): car wash, breakdown help and
 * battery replacement, booked from a QR code in the car. Every /api/od/* route is in
 * server/ondemand/routes.js and the route modules it loads. Pages: /go/<code> (the customer)
 * and /partner (the mechanic's on-demand screen).
 *
 * Voice socket (server/voice/, protocol in contracts/voice-socket.md)
 *   POST /api/voice/sessions         {role, lang, ringId?, deskUser?, mode?, jobId?} -> {sessionId, wsUrl, token, expiresAt}
 *                                    mode 'ondemand' + jobId: a call from /go (the on-demand agent)
 *                                    customer: x-customer-token or anonymous; desk: signed-in desk staff
 *   WS   /v1/session?token=          the voice socket, for a caller or a desk page.
 *                                    CARFIX_VOICE_ENGINE: call (call.js, default) | gemini (docs/gemini-lane.md) | conductor | stub
 *                                    CARFIX_HOLD_MAX_MIN (20): then "we'll call you back"; CARFIX_HOLD_TICK_SEC (20)
 *   GET  /api/voice/timing           staff: turn stage times, {summary: {span: {count, median, p95}}, turns: last 50}
 *
 * API keys are only read on the server and are never sent to the browser.
 *
 * Data: with Supabase configured, every table is loaded from Supabase into an
 * in-memory SQLite before the server listens, and each write is sent back in
 * the background (server/sync.js). Run ONE instance only: two would each hold
 * a different copy.
 */

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const call = require('./call');
const speech = require('./speech');
const limits = require('./limits');
const budget = require('./budget');
const brain = require('./brain');
const bookings = require('./bookings');
const live = require('./live');
const staff = require('./staff');
const insights = require('./insights');
const { LANGUAGES } = require('./phrases');
const pricing = require('./pricing');
const voice = require('./voice/session');
const team = require('./team');
const ondemand = require('./ondemand/routes');
const sync = require('./sync');
const { createClient } = require('./supabase');

const { catalogue } = pricing;

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_JSON_BYTES = 16 * 1024;
const MAX_AUDIO_BYTES = 1200 * 1024; // about 35 seconds of 16 kHz mono audio

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

const SECURITY_HEADERS = {
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' data:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'microphone=(self), camera=(), geolocation=(self)',
  'cross-origin-opener-policy': 'same-origin',
};

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Tell the page this call now uses the browser's voice, and why. */
const switchedError = (reason) => Object.assign(new HttpError(409, 'Switched to the browser voice', 'voice_switched'), { reason });

function send(res, status, body, headers = {}) {
  const https = config.trustProxy && String(res.req?.headers['x-forwarded-proto'] || '').startsWith('https');
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    ...(https ? { 'strict-transport-security': 'max-age=15552000' } : {}),
    ...headers,
  });
  res.end(body);
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  send(res, status, data, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (tooLarge) return; // keep draining so the 413 reply can be delivered
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        reject(new HttpError(413, 'Request is too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => !tooLarge && resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req, MAX_JSON_BYTES);
  if (!raw.length) return {};
  try {
    const value = JSON.parse(raw.toString('utf8'));
    return value && typeof value === 'object' ? value : {};
  } catch {
    throw new HttpError(400, 'Request body must be JSON');
  }
}

let warnedProxy = false;
function clientIp(req) {
  if (!config.trustProxy && req.headers['x-forwarded-for'] && !warnedProxy) {
    warnedProxy = true;
    console.warn('[server] requests come through a proxy, but TRUST_PROXY is not set: every visitor will share one rate limit. Set TRUST_PROXY=true on your host.');
  }
  if (config.trustProxy) {
    // Render sits behind Cloudflare, which always overwrites cf-connecting-ip
    // with the real visitor, so it cannot be faked to dodge the rate limit.
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (cf) return cf.slice(0, 64);
    // Behind one proxy (most hosts), the last address is the one it saw.
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (forwarded.length) return forwarded[forwarded.length - 1];
  }
  return req.socket.remoteAddress || 'unknown';
}

function limit(req, group) {
  if (!limits.allow(clientIp(req), group)) throw new HttpError(429, 'Too many requests. Please wait a minute and try again.');
}

const deskIdOf = (req) => String(req.headers['x-desk-id'] || '').slice(0, 64);

/** The signed-in customer (from the app's token), or null. */
function customerOf(req, url) {
  const token = String(req.headers['x-customer-token'] || url.searchParams.get('token') || '').slice(0, 100);
  return token ? bookings.customerByToken(token) : null;
}

function needCustomer(req, url) {
  const c = customerOf(req, url);
  if (!c) throw new HttpError(401, 'Please sign in again.', 'signed_out');
  return c;
}

const staffTokenOf = (req, url) => String(req.headers['x-staff-token'] || url.searchParams.get('staff_token') || '').slice(0, 4096);

/** May this staff member do it? need: 'desk' | 'any' | { mechanicId, read? } (read: the desk may look too). */
function staffMay(who, need) {
  if (who.role === 'team') return true; // the shared passcode, without Supabase: everything, as before
  if (need === 'any') return true;
  if (need === 'desk') return who.role === 'desk';
  if (who.role === 'mechanic') return who.mechanicId === need.mechanicId;
  return Boolean(need.read && who.role === 'desk');
}

/**
 * The signed-in staff member, checked for `need`. A token (x-staff-token) is
 * checked against Supabase Auth (or, without Supabase, the in-memory sign-ins).
 * Without Supabase, the shared STAFF_PASSCODE still opens everything.
 */
async function needStaff(req, url, need = 'desk') {
  const token = staffTokenOf(req, url);
  if (token) {
    let who;
    try {
      who = await staff.verify(token);
    } catch (err) {
      throw new HttpError(err.status || 503, err.message, err.code);
    }
    if (!who) throw new HttpError(401, 'Please sign in again.', 'staff_signed_out');
    if (!staffMay(who, need)) throw new HttpError(403, who.role === 'mechanic' ? 'Mechanics only see their own jobs.' : 'Only the mechanic on the job can change it.', 'forbidden');
    return who;
  }
  if (config.supabaseEnabled) throw new HttpError(401, 'Please sign in.', 'staff_signed_out');
  if (config.staffPasscode && !staff.passcodeMatches(req.headers['x-staff-pass'] || url.searchParams.get('pass') || '')) {
    throw new HttpError(401, 'Enter the team passcode.', 'passcode');
  }
  return { role: 'team' };
}

/**
 * The desk person signed in on this screen (server/team.js), from their own
 * staff account. Marks them as on the desk. The shared passcode (no Supabase)
 * is not a person: routes that need one answer 401 sign_in.
 */
async function needPerson(req, url) {
  const who = await needStaff(req, url, 'desk');
  const person = team.personFor(who);
  if (!person) throw new HttpError(401, 'Sign in to the desk with your own email.', 'sign_in');
  team.seen(person.id);
  return person;
}

/** A desk person as their own screen sees them. */
const personCard = (p) => ({ id: p.id, name: p.name, lead: Boolean(p.lead), speaks: p.speaks, speaksNames: p.speaks.map((l) => team.LANGUAGE_NAMES[l] || l), shift: p.shift || null });

/** A result from bookings.js: { error, status } becomes an error reply. */
function ok(result) {
  if (result && result.error) throw new HttpError(result.status || 409, result.error);
  return result;
}

/** A staff.js call: its errors become error replies. */
async function staffCall(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof staff.StaffError) throw new HttpError(err.status, err.message, err.code);
    throw err;
  }
}

/** Save the call for the desk's history and tell the screens it changed. */
function track(view) {
  if (view) bookings.saveCall(view, view.customer ? view.customer.id : null);
  return view;
}

/**
 * Who may open a voice socket, decided by the app's own sign-in (same rules as
 * /api/call/start and the staff routes). Returns the token's claims.
 */
async function voiceClaims(req, url, body) {
  const lang = body.lang == null ? 'en' : String(body.lang);
  if (body.role === 'desk') {
    const who = await needStaff(req, url, 'desk');
    return { role: 'desk', sub: String(who.email || body.deskUser || 'desk').slice(0, 128), lang };
  }
  if (body.role != null && body.role !== 'customer') throw new HttpError(400, 'role must be customer or desk');
  const customer = customerOf(req, url);
  if (body.ringId) {
    // Answering a reminder ring: only the customer it rings may take it.
    if (!customer) throw new HttpError(401, 'Please sign in again.', 'signed_out');
    const ring = bookings.activeRing(customer.id);
    if (!ring || ring.id !== String(body.ringId)) throw new HttpError(404, 'This call has ended.');
    const booking = bookings.getBooking(ring.bookingId);
    return { role: 'customer', sub: customer.id, phone: customer.phone || null, lang: (booking && booking.lang) || lang, direction: 'outbound', visitId: ring.id };
  }
  // Anonymous callers are allowed, as on /api/call/start. While building, a phone
  // number or an outbound visit can be given directly (see voice.devTokensEnabled).
  const dev = voice.devTokensEnabled();
  const devPhone = dev && body.phone ? String(body.phone).replace(/[\s-]/g, '') : null;
  return {
    role: 'customer',
    sub: customer ? customer.id : `anon-${crypto.randomBytes(8).toString('hex')}`,
    phone: customer ? customer.phone || null : devPhone,
    lang,
    direction: dev && body.direction === 'outbound' ? 'outbound' : 'inbound',
    visitId: dev && body.visitId != null ? String(body.visitId) : null,
    // The on-demand page (/go): the session runs the on-demand agent for this job.
    ...(body.mode === 'ondemand' ? { mode: 'ondemand', jobId: String(body.jobId || '').slice(0, 64) || null } : {}),
  };
}

/** The dialogue behind the voice socket: CARFIX_VOICE_ENGINE = call (default) | gemini | conductor | stub. */
function voiceEngine(name = String(process.env.CARFIX_VOICE_ENGINE || 'call').trim().toLowerCase()) {
  if (name === 'stub') return require('./voice/stub-conductor').createConductor;
  // Gemini Live talks, our tools decide, call.js through call-conductor is the backup (docs/gemini-lane.md).
  if (name === 'gemini') return require('./voice/hybrid-conductor').createHybridConductorFactory();
  if (name === 'conductor') {
    const { createConductorFactory } = require('./voice/conductor');
    const { createAppClient } = require('./voice/app-client');
    const { createAppMock } = require('./voice/app-mock');
    const { createExtractor } = require('./voice/extractor');
    const extractor = createExtractor({ apiKey: config.anthropicKey });
    return createConductorFactory({ app: createAppClient(createAppMock({ seed: 'demo' })), extractor, playbackAcks: true });
  }
  if (name !== 'call') console.warn(`[voice] CARFIX_VOICE_ENGINE="${name}" is not call, gemini, conductor or stub; using call.`);
  return require('./voice/call-conductor').createCallConductorFactory();
}

const PAGES = { '/desk': 'desk.html', '/mechanic': 'mechanic.html', '/partner': 'partner.html', '/go': 'go.html' };
// /go/<code>: the page a QR sticker opens (the code is read by the page).
const pageFor = (pathname) => PAGES[pathname] || (/^\/go\/[A-Za-z0-9-]{1,32}$/.test(pathname) ? 'go.html' : null);

function serveStatic(req, res, pathname) {
  // The homepage is the on-demand page (/go); the old booking page is gone (Ruthran, 13 Dec 2026).
  if (pathname === '/' || pathname === '/index.html') {
    const q = req.url.indexOf('?');
    return send(res, 302, undefined, { Location: `/go${q >= 0 ? req.url.slice(q) : ''}`, 'Cache-Control': 'no-store' });
  }
  let relative;
  try {
    relative = pathname === '/' ? 'index.html' : pageFor(pathname) || decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    return sendJson(res, 400, { error: 'Bad path' });
  }
  const filePath = path.normalize(path.join(PUBLIC_DIR, relative));
  // Never serve anything outside /public.
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return sendJson(res, 403, { error: 'Not allowed' });
  }
  fs.readFile(filePath, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'Not found' });
    send(res, 200, req.method === 'HEAD' ? undefined : data, {
      'content-type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'content-length': data.length,
      'cache-control': 'no-cache',
    });
  });
}

let lastKeyCheck = 0;

/** Everything the service desk shows, with the numbers at the top. */
function deskOverview() {
  // Saved calls, with the in-memory version of any live call (it is fresher).
  const byId = new Map(bookings.recentCalls().map((c) => [c.callId, c]));
  const inMemory = call.liveCalls();
  // A saved call still "in progress" that is no longer in memory was left mid-way
  // (the page closed, or the server restarted): it is not live any more.
  for (const [id, c] of byId) if (c.status === 'in_progress') byId.set(id, { ...c, status: 'abandoned' });
  for (const c of inMemory) byId.set(c.callId, c);
  const calls = [...byId.values()].sort((a, b) => b.startedAt - a.startedAt);
  const all = bookings.allBookings();

  // Who is on the desk, and whose screen each handed-over call rings.
  const now = Date.now();
  const open = calls.filter((c) => c.status === 'handoff' && c.takenBy && !(c.desk && c.desk.outcome) && now - (c.takenBy.at || 0) < 2 * 3600 * 1000);
  // A person on the live line with a caller (the voice queue) is on a call too.
  const tickets = ticketsByCall();
  const onLine = [];
  for (const [callId, t] of tickets) {
    const p = t.state === 'connected' && team.personByEmail(t.deskUser);
    const c = p && calls.find((x) => x.callId === callId);
    if (p && !open.some((o) => o.takenBy.id === p.id)) onLine.push({ takenBy: { id: p.id }, callId, takenAt: now - (t.waitedMs || 0), caller: (c && c.customer && c.customer.name) || 'Caller', job: c && c.job ? c.job.name : null });
  }
  const people = team.team(
    [
      ...open.map((c) => ({ takenBy: c.takenBy, callId: c.callId, takenAt: c.takenBy.at, caller: (c.customer && c.customer.name) || 'Caller', job: c.job ? c.job.name : null })),
      ...onLine,
    ],
    now,
  );
  for (const c of calls) {
    if (c.status !== 'handoff') continue;
    // The caller may have added their number on the handover screen since.
    if (c.customer && c.customer.id && !c.customer.phone) {
      const fresh = bookings.getCustomer(c.customer.id);
      if (fresh && fresh.phone) c.customer = { ...c.customer, phone: fresh.phone, name: c.customer.name || fresh.name || null };
    }
    const t = tickets.get(c.callId) || null;
    c.ticket = t ? { ticketId: t.ticketId, state: t.state, waitedMs: t.waitedMs, deskUser: t.deskUser || null, position: t.position } : null;
    c.route = team.route(c, people, now, { ticket: t, holdMaxMs: holdMaxMs() });
  }
  const inbound = calls.filter((c) => c.kind !== 'reminder');
  const count = (status) => inbound.filter((c) => c.status === status).length;
  const finished = inbound.filter((c) => c.status !== 'in_progress' && c.status !== 'abandoned');
  const resolved = count('booked') + count('quoted') + count('not_served');
  const durations = finished.map((c) => c.durationSec).filter((n) => Number.isFinite(n));
  return {
    stats: {
      calls: inbound.length,
      live: calls.filter((c) => c.status === 'in_progress').length,
      booked: count('booked'),
      handoff: count('handoff'),
      notServed: count('not_served'),
      aiResolvedPct: finished.length ? Math.round((100 * resolved) / finished.length) : null,
      avgCallSec: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
      openBookings: all.filter((b) => !['done', 'cancelled'].includes(b.status)).length,
      remindersDue: all.filter((b) => b.reminderDue).length,
    },
    calls,
    bookings: all,
    notServiceable: bookings.notServiceableList(),
    visitFee: bookings.policy.visitFee,
    settings: bookings.getSettings(),
    ...callbackLists(),
    holds: bookings.activeHolds(),
    people,
    team: insights.team(people, calls, now),
    today: insights.today(calls, now),
    aliases: bookings.allAliases(),
    jobs: catalogue.jobs.map((j) => ({ code: j.code, name: pricing.jobName(j.code, 'en'), kind: j.kind, where: j.where })),
    cities: catalogue.cities.map((c) => ({ id: c.id, name: c.name.en })),
    // Waiting for a person (voice-v2): hold music on the call; nobody on the desk, or this
    // long on hold, and the caller is told we'll call back. The best person is offered it first.
    holdMaxMinutes: holdMaxMs() / 60000,
    offerFirstSeconds: team.OFFER_FIRST_MS / 1000,
  };
}

/* ---------- callbacks: tickets the voice queue kept as "we'll call you back" ---------- */

// Which callbacks the desk has done. In memory, like the queue's tickets themselves.
const callbacksDone = new Map(); // ticketId -> { at, by }

/** A queue ticket as the desk's callback list shows it: number, problem, when, how long they waited. */
function ticketRow(t, packet) {
  const p = packet || {};
  const customer = p.customer || null;
  return {
    ticketId: t.ticketId,
    callId: (p && p.callId) || t.callId || null,
    state: t.state,
    kind: t.kind,
    urgent: t.urgent,
    lang: t.lang,
    language: team.LANGUAGE_NAMES[t.lang] || t.lang || null,
    phone: (customer && customer.phone) || null,
    name: (customer && customer.name) || null,
    problem: p.summary || p.problem || (p.job && p.job.name) || null,
    calledAt: p.startedAt || null,
    waitedMs: t.waitedMs,
    deskUser: t.deskUser || null,
    done: callbacksDone.get(t.ticketId) || null,
  };
}

/** { callbacks: open callbacks first, then the done ones; waiting: callers waiting for a person now }. */
function callbackLists() {
  const queue = voiceGateway && voiceGateway.queue;
  if (!queue) return { callbacks: [], waiting: [] };
  const list = queue.list();
  const row = (t) => ticketRow(t, (queue.get(t.ticketId) || {}).packet);
  const callbacks = list.filter((t) => t.state === 'callback').map(row);
  callbacks.sort((a, b) => Boolean(a.done) - Boolean(b.done) || b.urgent - a.urgent);
  return { callbacks, waiting: list.filter((t) => t.state === 'waiting').map(row) };
}

/** The voice queue's ticket for each call.js call (by the call id in its packet), newest first. */
function ticketsByCall() {
  const queue = voiceGateway && voiceGateway.queue;
  const out = new Map();
  if (!queue) return out;
  for (const t of queue.list()) {
    const full = queue.get(t.ticketId);
    const callId = (full && full.packet && full.packet.callId) || null;
    if (callId && !out.has(callId)) out.set(callId, t);
  }
  return out;
}

/** The hold limit the voice queue uses (CARFIX_HOLD_MAX_MIN, 20 minutes). */
const holdMaxMs = () => (voiceGateway && voiceGateway.queue && voiceGateway.queue.timings.callbackAfterMs) || 20 * 60 * 1000;

/**
 * Change a handed-over call from the desk: the one in memory, or its saved
 * copy after a restart. `move` returns an error message, or null.
 */
function onHandedCall(callId, move) {
  const live = call.getCall(callId);
  if (live) {
    const err = move(live);
    if (err) throw new HttpError(409, err);
    return track(call.deskView(live));
  }
  const saved = bookings.savedCall(callId);
  if (!saved) throw new HttpError(404, 'Call not found');
  const view = saved.view;
  const err = move(view);
  if (err) throw new HttpError(409, err);
  bookings.saveCall(view, saved.customerId);
  return view;
}

const areaFrom = (q) => (q('area') ? { name: q('area').slice(0, 60), zone: q('zone').slice(0, 20) || null } : null);

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;
  const q = (name) => url.searchParams.get(name) || '';
  const is = (method, p) => req.method === method && pathname === p;

  if (is('GET', '/api/health')) {
    // A rejected key stays off until a check passes; look again at most once a minute.
    if (budget.status().brain === 'key_rejected' && Date.now() - lastKeyCheck > 60_000) {
      lastKeyCheck = Date.now();
      await brain.checkKey();
    }
    const { brain: claude, voice } = budget.status();
    // Always ok: a slow Supabase must not make the host restart us (and lose the writes waiting).
    return sendJson(res, 200, { ok: true, claude, voice, data: sync.status() });
  }

  if (is('GET', '/api/config')) {
    return sendJson(res, 200, {
      brand: config.brand,
      languages: LANGUAGES.filter((l) => config.languages.includes(l.id)),
      brain: config.claudeEnabled ? 'claude' : 'rules',
      speech: config.sarvamEnabled ? 'sarvam' : 'browser',
      limits: budget.status(),
      // Only the cities we book in (CARFIX_SERVICE_CITIES); the sign-up screen adds "Another city".
      cities: pricing.servedCities().map((id) => ({ id, name: pricing.cityName(id) })),
      visitFee: bookings.policy.visitFee,
      staffLocked: Boolean(config.supabaseEnabled || config.staffPasscode),
      // email: Supabase accounts; passcode: the built-in emails with STAFF_PASSCODE; open: your own machine.
      staffAuth: config.supabaseEnabled ? 'email' : config.staffPasscode ? 'passcode' : 'open',
      // Without Supabase the desk signs in with a name and the team passcode: the built-in desk people.
      ...(config.supabaseEnabled
        ? {}
        : { deskPeople: team.DEFAULT_ROSTER.map((p) => ({ email: p.email, name: p.name, speaks: p.speaks.map((l) => team.LANGUAGE_NAMES[l] || l) })) }),
    });
  }

  /* ---------- the customer ---------- */

  if (is('POST', '/api/me')) {
    limit(req, 'account');
    const body = await readJson(req);
    return sendJson(res, 200, ok(bookings.signUp({ phone: body.phone, name: body.name, city: body.city, otherCity: body.otherCity })));
  }

  if (is('GET', '/api/me')) {
    limit(req, 'desk');
    const c = needCustomer(req, url);
    return sendJson(res, 200, {
      customer: bookings.publicCustomer(c),
      bookings: bookings.bookingsForCustomer(c.id),
      calls: bookings.callsForCustomer(c.id),
      ring: bookings.activeRing(c.id),
    });
  }

  if (is('POST', '/api/me/details')) {
    limit(req, 'account');
    const c = needCustomer(req, url);
    const body = await readJson(req);
    const result = ok(bookings.updateCustomer(c.id, { phone: body.phone, name: body.name }));
    call.updateCaller(result.customer.id, { phone: result.customer.phone, name: result.customer.name });
    return sendJson(res, 200, result);
  }

  if (is('GET', '/api/me/events')) {
    limit(req, 'desk');
    const c = needCustomer(req, url);
    return live.subscribe(req, res, { role: 'customer', id: c.id, headers: SECURITY_HEADERS });
  }

  if (is('GET', '/api/me/next-slots')) {
    limit(req, 'desk');
    const c = needCustomer(req, url);
    const city = c.city || (c.lastArea && c.lastArea.city) || null;
    const day = q('day') === '' ? null : Number(q('day'));
    const part = ['morning', 'afternoon', 'evening'].includes(q('part')) ? q('part') : null;
    const slots = city ? bookings.nextFreeSlots({ city, area: c.lastArea, count: Number(q('count')) || 3, day: Number.isInteger(day) ? day : null, part }) : [];
    return sendJson(res, 200, { slots, minNoticeMinutes: bookings.getSettings().minNoticeMinutes });
  }

  let m = /^\/api\/me\/bookings\/(CF\d{4,8})\/(times|spot|time|cancel|decision|talk)$/.exec(pathname);
  if (m) {
    const [, id, what] = m;
    const c = needCustomer(req, url);
    const own = bookings.getBooking(id);
    if (!own || own.customer.id !== c.id) throw new HttpError(404, 'Booking not found');
    if (what === 'times' && req.method === 'GET') {
      limit(req, 'desk');
      const days = bookings.freeWindows({ city: own.city, area: own.area, from: q('from'), days: Number(q('days')) || 7, exceptBookingId: own.id, preferMechanicId: own.mechanicId });
      return sendJson(res, 200, { days, current: bookings.customerView(own).slot, daysAhead: bookings.policy.daysAhead });
    }
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
    limit(req, 'turn');
    const body = await readJson(req);
    let result;
    if (what === 'spot') result = bookings.setSpot(id, c.id, body);
    if (what === 'time') result = bookings.reschedule(id, { date: body.date, startHour: Number(body.startHour) }, 'customer', c.id);
    if (what === 'cancel') result = bookings.cancel(id, 'customer', c.id);
    if (what === 'decision') result = bookings.decide(id, c.id, body.decision === 'approve' ? 'approve' : 'decline');
    if (what === 'talk') result = bookings.requestDesk(id, c.id);
    return sendJson(res, 200, { booking: bookings.customerView(ok(result).booking) });
  }

  m = /^\/api\/me\/rings\/([\w-]{1,64})\/decline$/.exec(pathname);
  if (m && req.method === 'POST') {
    needCustomer(req, url);
    bookings.ringEnded(m[1], 'declined');
    return sendJson(res, 200, { ok: true });
  }

  /* ---------- the call ---------- */

  if (is('POST', '/api/call/start')) {
    limit(req, 'start');
    const body = await readJson(req);
    const customer = customerOf(req, url);
    if (body.ringId) {
      // The customer picked up a reminder call.
      if (!customer) throw new HttpError(401, 'Please sign in again.', 'signed_out');
      const answered = ok(bookings.answerRing(body.ringId, customer.id));
      const reply = call.startReminderCall({ booking: answered.booking, visitor: clientIp(req), customer: bookings.publicCustomer(customer) });
      track(reply.agent);
      return sendJson(res, 200, reply);
    }
    const reply = call.startCall({ lang: String(body.lang || 'en'), visitor: clientIp(req), customer: bookings.publicCustomer(customer) });
    track(reply.agent);
    return sendJson(res, 200, reply);
  }

  if (is('POST', '/api/call/stt')) {
    limit(req, 'audio');
    const c = call.getCall(q('callId'));
    if (!c || c.status !== 'in_progress') throw new HttpError(404, 'This call has ended.');
    if (!c.useSarvam) throw switchedError(c.voiceNotice || 'credits_used');
    if (c.listenedSec >= call.MAX_LISTEN_SEC) {
      call.useBrowserVoice(c, 'call_limit');
      throw switchedError('call_limit');
    }
    const audio = await readBody(req, MAX_AUDIO_BYTES);
    if (audio.length < 1000) return sendJson(res, 200, { text: '', lang: null });
    try {
      const heardStart = Date.now();
      const heard = await speech.transcribe(audio);
      c.hearMs.push(Date.now() - heardStart);
      if (c.hearMs.length > 60) c.hearMs.shift();
      const lang = heard.probability == null || heard.probability >= 0.5 ? heard.language : null;
      c.lastHeard = { text: heard.text, lang };
      // 16 kHz, 16-bit mono: 32,000 bytes a second.
      c.listenedSec += Math.max(0, audio.length - 44) / 32000;
      if (c.listenedSec >= call.MAX_LISTEN_SEC) call.useBrowserVoice(c, 'call_limit'); // from the next reply on
      return sendJson(res, 200, { text: heard.text, lang });
    } catch (err) {
      console.warn(`[sarvam] speech to text failed: ${err.message}`);
      if (err.creditUsedUp) {
        budget.markSarvamUsedUp();
        call.useBrowserVoice(c, 'credits_used');
        throw switchedError('credits_used');
      }
      throw new HttpError(502, 'Could not hear that clearly. Please try again or type.');
    }
  }

  if (is('POST', '/api/call/turn')) {
    limit(req, 'turn');
    const body = await readJson(req);
    const c = call.getCall(body.callId);
    const text = String(body.text || '');
    const heardLang = c && c.lastHeard && c.lastHeard.text === text.trim() ? c.lastHeard.lang : null;
    const started = Date.now();
    const result = await call.handleTurn(body.callId, text, heardLang);
    if (!result) throw new HttpError(404, 'This call has ended. Start a new call.');
    const a = track(result.agent);
    // Callers' words are only logged on your own machine, never by default on a public host.
    if (config.logTurns) console.log(
      `[turn] ${a.callId.slice(0, 6)} heard "${text.trim().slice(0, 70) || '(nothing)'}" -> ${a.status === 'in_progress' ? a.step : a.status}` +
        `${a.handoffReason ? ` (${a.handoffReason})` : ''}, ${result.lang}, ${a.understoodBy || 'rules'}, ${Date.now() - started} ms`,
    );
    return sendJson(res, 200, result);
  }

  if (is('GET', '/api/call/speech')) {
    limit(req, 'audio');
    const reply = call.replyText(q('callId'), q('n'));
    if (!reply) throw new HttpError(404, 'No such reply.');
    const sentence = speech.splitSentences(reply.text)[Number(q('part') || 0)];
    if (!sentence) throw new HttpError(404, 'No such part of the reply.');
    try {
      const spokeStart = Date.now();
      const audio = await speech.synthesize(sentence, reply.lang);
      const spoken = call.getCall(q('callId'));
      if (spoken) {
        if (audio.cached) spoken.savedLetters += sentence.length;
        else {
          const model = speech.voiceFor(reply.lang).model;
          spoken.spoken[model] = (spoken.spoken[model] || 0) + sentence.length;
          spoken.speakMs.push(Date.now() - spokeStart);
          if (spoken.speakMs.length > 60) spoken.speakMs.shift();
        }
      }
      return send(res, 200, audio.data, {
        'content-type': audio.mime,
        'content-length': audio.data.length,
        'cache-control': 'private, max-age=600',
      });
    } catch (err) {
      console.warn(`[sarvam] text to speech failed: ${err.message}`);
      if (err.creditUsedUp) {
        budget.markSarvamUsedUp();
        const c = call.getCall(q('callId'));
        if (c) call.useBrowserVoice(c, 'credits_used');
        throw switchedError('credits_used');
      }
      throw new HttpError(502, 'Voice is not available right now.');
    }
  }

  if (is('POST', '/api/call/hangup')) {
    const body = await readJson(req);
    const agent = track(call.hangUp(body.callId));
    return agent ? sendJson(res, 200, { agent }) : sendJson(res, 404, { error: 'Call not found' });
  }

  if (is('GET', '/api/call/status')) {
    limit(req, 'desk');
    const result = call.callStatus(q('callId'));
    return result ? sendJson(res, 200, result) : sendJson(res, 404, { error: 'Call not found' });
  }

  /* ---------- staff sign-in ---------- */

  if (is('POST', '/api/staff/login')) {
    limit(req, 'login');
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase().slice(0, 200);
    if (email && !limits.allow(`email:${email}`, 'loginEmail')) throw new HttpError(429, 'Too many sign-in attempts. Wait a minute and try again.');
    const signedIn = await staffCall(() => staff.login(email, body.password));
    const person = team.personFor({ ...signedIn, email: signedIn.email });
    const { profile, ...rest } = signedIn; // eslint-disable-line no-unused-vars
    return sendJson(res, 200, { ...rest, ...(person ? { person: personCard(person) } : {}) });
  }

  if (is('POST', '/api/staff/refresh')) {
    limit(req, 'login');
    const body = await readJson(req);
    const { profile, ...rest } = await staffCall(() => staff.refresh(body.refreshToken)); // eslint-disable-line no-unused-vars
    const person = team.personFor({ ...rest, profile });
    return sendJson(res, 200, { ...rest, ...(person ? { person: personCard(person) } : {}) });
  }

  if (is('POST', '/api/staff/logout')) {
    await staff.logout(staffTokenOf(req, url));
    return sendJson(res, 200, { ok: true });
  }

  if (is('GET', '/api/staff/me')) {
    limit(req, 'desk');
    const who = await needStaff(req, url, 'any');
    const person = team.personFor(who);
    return sendJson(res, 200, { role: who.role, mechanicId: who.mechanicId || null, displayName: who.displayName || null, email: who.email || null, ...(person ? { person: personCard(person) } : {}) });
  }

  /* ---------- the service desk ---------- */

  if (is('GET', '/api/desk')) {
    limit(req, 'desk');
    const who = await needStaff(req, url, 'desk');
    const person = team.personFor(who);
    if (person) team.seen(person.id); // a desk screen checking in keeps its person on the desk
    return sendJson(res, 200, deskOverview());
  }

  if (is('GET', '/api/desk/events')) {
    limit(req, 'desk');
    const who = await needStaff(req, url, 'desk');
    const person = team.personFor(who);
    if (person) {
      team.streamOpened(person.id);
      req.on('close', () => team.streamClosed(person.id));
    }
    return live.subscribe(req, res, { role: 'desk', headers: SECURITY_HEADERS });
  }

  /* ---------- the desk: people ---------- */

  if (is('GET', '/api/desk/people')) {
    limit(req, 'desk');
    await needStaff(req, url, 'desk');
    return sendJson(res, 200, { people: team.team([], Date.now()).map((p) => ({ id: p.id, name: p.name, lead: p.lead, speaks: p.speaksNames, state: p.state })) });
  }

  if (is('POST', '/api/desk/signin')) {
    limit(req, 'desk');
    const person = await needPerson(req, url);
    const body = await readJson(req);
    team.signIn(person.id, body.available !== false);
    bookings.events.emit('change', { type: 'people', at: Date.now() });
    return sendJson(res, 200, { person: personCard(person) });
  }

  if (is('POST', '/api/desk/status')) {
    limit(req, 'desk');
    const person = await needPerson(req, url);
    const body = await readJson(req);
    team.setStatus(person.id, body.status === 'away' ? 'away' : 'available', Number(body.awayUntil) || null);
    bookings.events.emit('change', { type: 'people', at: Date.now() });
    return sendJson(res, 200, { ok: true });
  }

  if (is('POST', '/api/desk/signout')) {
    limit(req, 'desk');
    const who = await needStaff(req, url, 'desk');
    const person = team.personFor(who);
    if (person) team.signOut(person.id);
    bookings.events.emit('change', { type: 'people', at: Date.now() });
    return sendJson(res, 200, { ok: true });
  }

  /* ---------- the desk: handed-over calls ---------- */

  if (is('POST', '/api/desk/take')) {
    limit(req, 'desk');
    const who = await needStaff(req, url, 'desk');
    const person = team.personFor(who) || { id: 'desk', name: 'The desk' };
    const body = await readJson(req);
    const agent = onHandedCall(String(body.callId || ''), (rec) => call.deskMoves.take(rec, person));
    return sendJson(res, 200, { agent });
  }

  if (is('POST', '/api/desk/pass')) {
    limit(req, 'desk');
    const person = await needPerson(req, url);
    const body = await readJson(req);
    const to = team.getPerson(body.to);
    if (!to || to.id === person.id) throw new HttpError(400, 'Pick a teammate.');
    const agent = onHandedCall(String(body.callId || ''), (rec) => call.deskMoves.pass(rec, person, to));
    return sendJson(res, 200, { agent });
  }

  if (is('POST', '/api/desk/release')) {
    limit(req, 'desk');
    const person = await needPerson(req, url);
    const body = await readJson(req);
    const agent = onHandedCall(String(body.callId || ''), (rec) => call.deskMoves.release(rec, person));
    return sendJson(res, 200, { agent });
  }

  if (is('POST', '/api/desk/close')) {
    limit(req, 'desk');
    const person = await needPerson(req, url);
    const body = await readJson(req);
    const OUTCOMES = ['no_booking', 'no_answer', 'not_car', 'duplicate', 'call_later'];
    const outcome = OUTCOMES.includes(body.outcome) ? body.outcome : 'no_booking';
    const agent = onHandedCall(String(body.callId || ''), (rec) => call.deskMoves.close(rec, person, outcome, body.note));
    team.callFinished(person.id);
    return sendJson(res, 200, { agent });
  }

  if (is('GET', '/api/desk/areas')) {
    limit(req, 'desk');
    await needPerson(req, url);
    const city = q('city') || null;
    if (!q('q')) return sendJson(res, 200, { areas: city ? bookings.cityAreas(city) : [], covers: null });
    return sendJson(res, 200, bookings.searchAreas(q('q').slice(0, 60), city));
  }

  if (is('GET', '/api/desk/times')) {
    limit(req, 'desk');
    await needPerson(req, url);
    return sendJson(res, 200, bookings.deskWindows({ city: q('city'), area: areaFrom(q), from: q('from') || null, days: Number(q('days')) || 2 }));
  }

  if (is('GET', '/api/desk/estimate')) {
    limit(req, 'desk');
    await needPerson(req, url);
    const codes = q('codes').split(',').filter(Boolean).slice(0, 3);
    return sendJson(res, 200, { estimate: bookings.estimate({ codes, segment: q('segment') || undefined, city: q('city') }) });
  }

  if (is('GET', '/api/desk/choices')) {
    limit(req, 'desk');
    await needPerson(req, url);
    return sendJson(res, 200, { mechanics: bookings.mechanicChoices({ city: q('city'), area: areaFrom(q), date: q('date'), startHour: Number(q('hour')), exceptBookingId: q('booking') || null }) });
  }

  if (is('POST', '/api/desk/book')) {
    limit(req, 'desk');
    const person = await needPerson(req, url);
    const body = await readJson(req);
    const callId = String(body.callId || '');
    const rec = call.getCall(callId) || (bookings.savedCall(callId) || {}).view;
    if (!rec) throw new HttpError(404, 'Call not found');
    if (rec.status !== 'handoff') throw new HttpError(409, 'This call was not handed over');
    if (rec.booking) throw new HttpError(409, `Already booked: ${rec.booking.id}`);
    if (rec.takenBy && rec.takenBy.id !== person.id) throw new HttpError(409, `${rec.takenBy.name} has this call`);
    const codes = (Array.isArray(body.codes) ? body.codes : []).map(String).slice(0, 3);
    // A number taken on the phone is saved to their account too, as if they typed it in the app.
    let customerId = rec.customer ? rec.customer.id : null;
    if (customerId && body.phone && !rec.customer.phone) {
      const saved = bookings.updateCustomer(customerId, { phone: body.phone });
      if (saved.error) throw new HttpError(saved.status || 400, saved.error);
      customerId = saved.customer.id;
      call.updateCaller(customerId, { phone: saved.customer.phone, name: saved.customer.name });
      if (customerId !== rec.customer.id) call.updateCaller(rec.customer.id, { phone: saved.customer.phone, name: saved.customer.name });
    }
    const result = bookings.createBooking({
      source: 'desk',
      by: person.name,
      callId,
      lang: rec.languageId || rec.lang || 'en',
      customer: { id: customerId, name: body.name || (rec.customer && rec.customer.name), phone: body.phone || (rec.customer && rec.customer.phone) },
      problem: rec.problem || rec.problemText || '',
      summary: rec.summary || rec.problemSummary || null,
      transcript: rec.transcript || [],
      codes,
      car: { name: String(body.car?.name || ''), segment: ['hatchback', 'sedan', 'suv'].includes(body.car?.segment) ? body.car.segment : undefined },
      city: String(body.city || ''),
      area: { name: String(body.area?.name || ''), zone: body.area?.zone || null },
      spot: body.spot,
      note: body.note,
      slot: { date: String(body.date || ''), startHour: Number(body.startHour), mechanicId: body.mechanicId ? String(body.mechanicId) : undefined },
    });
    if (result.error === 'slot_taken') throw new HttpError(409, 'That time was just taken. Pick another.');
    if (result.error === 'no_job') throw new HttpError(400, 'Pick what needs fixing.');
    if (result.error === 'not_served') throw new HttpError(400, 'Pick one of our areas.');
    if (result.error) throw new HttpError(400, 'Pick a time from the list.');
    const b = result.booking;
    const mechanic = bookings.getMechanic(b.mechanicId);
    const agent = onHandedCall(callId, (r) => call.deskMoves.booked(r, person, b, mechanic));
    team.callFinished(person.id);
    return sendJson(res, 200, { booking: bookings.deskView(b), agent });
  }

  if (is('POST', '/api/desk/teach')) {
    limit(req, 'desk');
    const person = await needPerson(req, url);
    const body = await readJson(req);
    return sendJson(res, 200, ok(bookings.teachArea({ alias: body.alias, area: body.area, city: body.city, by: person.name })));
  }

  if (is('POST', '/api/desk/aliases')) {
    limit(req, 'desk');
    const person = await needPerson(req, url);
    if (!person.lead) throw new HttpError(403, 'A desk lead approves these.');
    const body = await readJson(req);
    return sendJson(res, 200, ok(bookings.approveAlias(body.key, person.name, body.approve !== false)));
  }

  if (is('POST', '/api/desk/reassign')) {
    limit(req, 'desk');
    const person = await needPerson(req, url);
    const body = await readJson(req);
    return sendJson(res, 200, { booking: bookings.deskView(ok(bookings.reassign(String(body.bookingId || ''), String(body.mechanicId || ''), person.name)).booking) });
  }

  if (is('POST', '/api/desk/reschedule')) {
    limit(req, 'desk');
    await needPerson(req, url);
    const body = await readJson(req);
    return sendJson(res, 200, { booking: bookings.deskView(ok(bookings.reschedule(String(body.bookingId || ''), { date: body.date, startHour: Number(body.startHour) }, 'desk')).booking) });
  }

  /* ---------- the desk: numbers ---------- */

  if (is('GET', '/api/desk/analytics')) {
    limit(req, 'desk');
    await needPerson(req, url);
    return sendJson(res, 200, insights.analytics(['today', 'week', 'month'].includes(q('range')) ? q('range') : 'week'));
  }

  if (is('GET', '/api/desk/ai')) {
    limit(req, 'desk');
    await needPerson(req, url);
    return sendJson(res, 200, insights.aiCost());
  }

  if (is('GET', '/api/desk/routing')) {
    limit(req, 'desk');
    await needPerson(req, url);
    return sendJson(res, 200, insights.routing());
  }

  if (is('POST', '/api/desk/remind')) {
    limit(req, 'desk');
    await needStaff(req, url, 'desk');
    const body = await readJson(req);
    const result = ok(bookings.ring(String(body.bookingId || ''), 'desk'));
    return sendJson(res, 200, { ring: result.ring, online: live.isOnline(result.ring.customerId) });
  }

  if (is('POST', '/api/desk/cancel')) {
    limit(req, 'desk');
    await needStaff(req, url, 'desk');
    const body = await readJson(req);
    return sendJson(res, 200, { booking: bookings.deskView(ok(bookings.cancel(String(body.bookingId || ''), 'desk')).booking) });
  }

  m = /^\/api\/desk\/bookings\/(CF\d{4,8})\/desk-request-done$/.exec(pathname);
  if (m && req.method === 'POST') {
    limit(req, 'desk');
    const who = await needStaff(req, url, 'desk');
    return sendJson(res, 200, { booking: bookings.deskView(ok(bookings.resolveDeskRequest(m[1], who.email || who.displayName || 'desk')).booking) });
  }

  if (pathname === '/api/desk/settings') {
    limit(req, 'desk');
    const who = await needStaff(req, url, 'desk');
    if (req.method === 'GET') return sendJson(res, 200, { settings: bookings.getSettings() });
    if (req.method !== 'PUT' && req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const body = await readJson(req);
    return sendJson(res, 200, ok(bookings.setSettings({ minNoticeMinutes: body.minNoticeMinutes }, who.email || who.displayName || 'desk')));
  }

  if (is('GET', '/api/desk/callbacks')) {
    limit(req, 'desk');
    await needStaff(req, url, 'desk');
    return sendJson(res, 200, callbackLists());
  }

  m = /^\/api\/desk\/callbacks\/(tk_[\w-]{1,64})\/done$/.exec(pathname);
  if (m && req.method === 'POST') {
    limit(req, 'desk');
    const who = await needStaff(req, url, 'desk');
    const ticket = voiceGateway.queue.get(m[1]);
    if (!ticket || ticket.state !== 'callback') throw new HttpError(404, 'Callback not found');
    if (!callbacksDone.has(m[1])) callbacksDone.set(m[1], { at: Date.now(), by: who.email || who.displayName || 'desk' });
    live.publish({ type: 'callbacks', at: Date.now() });
    return sendJson(res, 200, { callback: ticketRow(ticket, ticket.packet) });
  }

  if (is('GET', '/api/desk/holds')) {
    limit(req, 'desk');
    await needStaff(req, url, 'desk');
    return sendJson(res, 200, { holds: bookings.activeHolds() });
  }

  /* ---------- the mechanic ---------- */

  if (is('GET', '/api/mechanics')) {
    limit(req, 'desk');
    await needStaff(req, url, 'desk');
    return sendJson(res, 200, { mechanics: bookings.mechanicList(q('city') || null) });
  }

  m = /^\/api\/mechanic\/([\w-]{1,80})\/(jobs|events)$/.exec(pathname);
  if (m && req.method === 'GET') {
    limit(req, 'desk');
    await needStaff(req, url, { mechanicId: m[1], read: true });
    const mech = bookings.getMechanic(m[1]);
    if (!mech) throw new HttpError(404, 'Mechanic not found');
    if (m[2] === 'events') return live.subscribe(req, res, { role: 'mechanic', id: mech.id, headers: SECURITY_HEADERS });
    const card = bookings.mechanicList(mech.city).find((x) => x.id === mech.id);
    return sendJson(res, 200, { mechanic: card, jobs: bookings.bookingsForMechanic(mech.id) });
  }

  m = /^\/api\/mechanic\/([\w-]{1,80})\/jobs\/(CF\d{4,8})\/(status|final-quote|accept|not-here)$/.exec(pathname);
  if (m && req.method === 'POST') {
    limit(req, 'desk'); // staff actions have their own allowance, apart from callers' turns
    await needStaff(req, url, { mechanicId: m[1] });
    const body = await readJson(req);
    const [, mechanicId, id, what] = m;
    const result =
      what === 'status'
        ? bookings.mechanicStatus(id, mechanicId, String(body.status || ''))
        : what === 'accept'
          ? bookings.acceptJob(id, mechanicId, body.accept !== false, body.reason)
          : what === 'not-here'
            ? bookings.customerNotHere(id, mechanicId, body.note)
            : bookings.sendFinalQuote(id, mechanicId, body.items, body.reason);
    // A price far above the range without a reason: the screen asks for one.
    if (result && result.code === 'reason_needed') return sendJson(res, 400, { error: result.error, code: result.code, limit: result.limit });
    return sendJson(res, 200, { job: bookings.mechanicView(ok(result).booking) });
  }

  /* ---------- the voice socket ---------- */

  if (is('GET', '/api/voice/timing')) {
    // How long each stage of a turn takes over the socket: staff only, never callers' words.
    limit(req, 'desk');
    await needStaff(req, url, 'desk');
    const timing = require('./voice/timing');
    return sendJson(res, 200, { summary: timing.summary(), turns: timing.recentTurns(50) });
  }

  if (is('POST', '/api/voice/sessions')) {
    limit(req, 'start');
    const claims = await voiceClaims(req, url, await readJson(req));
    let session;
    try {
      session = voice.createSession(claims);
    } catch (err) {
      if (err.code === 'bad_claims') throw new HttpError(400, err.message);
      throw err;
    }
    return sendJson(res, 200, { sessionId: session.sessionId, wsUrl: voice.wsUrlFor(req, session.wsPath), token: session.token, expiresAt: session.expiresAt });
  }

  if (pathname.startsWith('/api/od/')) {
    return ondemand.handle(req, res, { url, pathname, readJson, sendJson, limit: (group) => limit(req, group), needStaff: (need) => needStaff(req, url, need), headers: SECURITY_HEADERS });
  }

  if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found' });
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
  return sendJson(res, 405, { error: 'Method not allowed' });
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    const status = err.status || 500;
    if (status === 500) console.error('[server]', err);
    if (status === 413) res.setHeader('connection', 'close');
    if (!res.headersSent) {
      sendJson(res, status, {
        error: status === 500 ? 'Something went wrong' : err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.reason ? { reason: err.reason } : {}),
      });
    }
  });
});

// WebSocket upgrades on /v1/session. Calls over the socket run the same dialogue
// as /api/call/* (call.js) unless CARFIX_VOICE_ENGINE says otherwise.
// A caller waiting for a person is offered first to one free desk person who speaks
// their language (server/team.js); after 45 seconds, or for an emergency, to everyone free.
// VOICE_TEST_LOG=1 (your own machine only): every voice call is written to logs/voice-tests/ for scripts/voice-report.js.
const testRecorder = require('./voice/recorder').createRecorder();
if (testRecorder) console.log(`[voice] test recorder on: ${testRecorder.root}`);
const voiceGateway = voice.attach(server, {
  createConductor: testRecorder ? testRecorder.wrap(voiceEngine()) : voiceEngine(),
  createEars: require('./voice/ears-chain').earsFromConfig(), // CARFIX_STT; undefined = Sarvam only
  onCallEvent: testRecorder ? testRecorder.onCallEvent : undefined,
  visitorOf: clientIp,
  preferDesks: (ticket, free) => team.preferDesks(ticket, free),
});

// Every change reaches the screens that may see it.
bookings.events.on('change', live.publish);
// A caller starts waiting, is taken, or is kept as a callback: every desk is told.
voiceGateway.queue.subscribe(() => live.publish({ type: 'queue', at: Date.now() }));

// A reminder rings the customer's app a few hours before the visit, if the
// app is open. Otherwise the desk sees "reminder due" and can ring it.
function ringDueReminders() {
  for (const b of bookings.dueReminders()) if (live.isOnline(b.customer.id)) bookings.ring(b.id, 'auto');
}

/**
 * With Supabase: read every table into the in-memory working copy. Nothing is
 * served until this has worked; if Supabase cannot be reached, keep trying
 * (starting empty would split customers' history).
 */
async function loadFromSupabase() {
  const client = createClient({ url: config.supabaseUrl, secretKey: config.supabaseSecretKey, publishableKey: config.supabasePublishableKey, timeoutMs: config.supabaseTimeoutMs });
  const working = sync.createSync({ client, baseBackoffMs: config.supabaseRetryMs });
  for (let attempt = 1; ; attempt++) {
    try {
      bookings.useDatabase(':memory:');
      const started = Date.now();
      const rows = await working.load(bookings.connection());
      sync.use(working);
      console.log(`Data: Supabase (${rows} rows loaded in ${Date.now() - started} ms; writes are sent in the background).`);
      return;
    } catch (err) {
      const wait = Math.min(30_000, 1000 * 2 ** attempt);
      console.error(`[supabase] could not load the data (try ${attempt}): ${err.message}. Trying again in ${wait / 1000}s.`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

async function start(port = config.port) {
  if (config.supabaseEnabled && !sync.active()) await loadFromSupabase();
  else if (!config.supabaseEnabled && (config.supabaseUrl || config.supabaseSecretKey)) {
    console.warn('[supabase] SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY and SUPABASE_SECRET_KEY are all needed; until then data stays in SQLite and staff use STAFF_PASSCODE.');
  }
  setInterval(ringDueReminders, 60 * 1000).unref();
  ondemand.startServices(); // on demand: dispatch, simulated partners, CarFix's rings
  if (!config.supabaseEnabled && !config.staffPasscode) console.warn('[server] STAFF_PASSCODE is not set: the service desk and mechanic screens are open to anyone with the link.');
  return new Promise((resolve) => {
    server.listen(port, () => {
      const actual = server.address().port;
      console.log(`${config.brand} is running. Open http://localhost:${actual} in Chrome.`);
      console.log(
        config.claudeEnabled
          ? `Understanding: Claude (${config.claudeModel}), with built-in rules as backup.`
          : 'Understanding: built-in rules (set ANTHROPIC_API_KEY to use Claude).',
      );
      console.log(
        config.sarvamEnabled
          ? `Voice: Sarvam (${config.sttModel} listening, a recommended voice per language speaking).`
          : "Voice: the browser's own speech (set SARVAM_API_KEY for Sarvam).",
      );
      console.log(config.supabaseEnabled ? 'Staff sign-in: Supabase accounts (email and password).' : `Data: SQLite (${config.databaseFile}). Staff: ${config.staffPasscode ? 'STAFF_PASSCODE' : 'open'}.`);
      console.log(
        `Limits${config.eventMode ? ' (EVENT_MODE)' : ''}: ${config.dailyAiCallLimit} AI calls a day, ${config.dailyAiCallsPerVisitor} per visitor, ` +
          `${config.maxTurns} turns and ${config.maxListenSec}s of listening per call, request limits x${config.rateLimitScale}.`,
      );
      brain.checkKey().then((state) => {
        if (state === 'ok') console.log('Claude key checked: it works.');
        if (state === 'unreachable') console.warn('Could not reach Anthropic to check the Claude key; calls will still try Claude.');
      });
      resolve(server);
    });
  });
}

let stopping = null;
/** Stop taking requests, then send Supabase every write still waiting. Resolves { ok, pending }. */
function stop({ flushMs = 20_000 } = {}) {
  if (stopping) return stopping;
  voiceGateway.close(); // open voice sockets would otherwise hold server.close() open
  server.close();
  const working = sync.active();
  stopping = working ? working.flush(flushMs) : Promise.resolve({ ok: true, pending: 0 });
  return stopping;
}

if (require.main === module) {
  start();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    // Render sends SIGTERM before a restart or sleep: flush the outbox first.
    process.on(signal, async () => {
      const result = await stop();
      if (sync.active()) console.log(result.ok ? '[supabase] every write was saved before stopping.' : `[supabase] stopping with ${result.pending} write(s) not saved.`);
      process.exit(0);
    });
  }
}

module.exports = { server, start, stop, voice: { createSession: voice.createSession, gateway: voiceGateway, engine: voiceEngine } };
