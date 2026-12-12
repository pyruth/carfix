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
 *   POST /api/me                     {phone?, name?, city, otherCity?} -> {customer, token}
 *   GET  /api/me                     the customer, their bookings and past calls (the same on every
 *                                    device signed in with the same number)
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
 * Staff sign-in (server/staff.js): email and password through Supabase Auth. Then
 * header x-staff-token (or ?staff_token= for live updates). The desk sees everything;
 * a mechanic only their own jobs. Without Supabase, x-staff-pass (STAFF_PASSCODE) still works.
 *   POST /api/staff/login            {email, password}      -> {role, mechanicId, displayName, token, expiresAt, refreshToken}
 *   POST /api/staff/refresh          {refreshToken}         -> the same, with a fresh token
 *   POST /api/staff/logout
 *   GET  /api/staff/me               who the token belongs to
 *
 * The desk
 *   GET  /api/desk                   calls, bookings, "not serviceable now", numbers
 *   GET  /api/desk/events?staff_token=  live updates
 *   POST /api/desk/take              {callId}               a person takes a handed-over call
 *   POST /api/desk/remind            {bookingId}            ring the customer's app: the reminder call
 *   POST /api/desk/cancel            {bookingId}
 *   POST /api/desk/bookings/:id/assign {mechanicId}         give a job to a free mechanic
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
 *   POST /api/mechanic/:id/jobs/:bookingId/status       {status: on_the_way | arrived | done}
 *   POST /api/mechanic/:id/jobs/:bookingId/final-quote  {items: [{label, amount}], reason?}  over 25% above the range
 *                                    needs a reason: else 400 {code: 'reason_needed', limit}
 *   POST /api/mechanic/:id/jobs/:bookingId/not-here     {note?}  customer not there: the booking becomes "missed"
 *   POST /api/mechanic/:id/jobs/:bookingId/release      {reason?}  "can't make it": back to the desk
 *
 * Voice socket (server/voice/, protocol in contracts/voice-socket.md)
 *   POST /api/voice/sessions         {role, lang, ringId?, deskUser?} -> {sessionId, wsUrl, token, expiresAt}
 *                                    customer: x-customer-token or anonymous; desk: signed-in desk staff
 *   WS   /v1/session?token=          the voice socket, for a caller or a desk page.
 *                                    CARFIX_VOICE_ENGINE: call (call.js, default) | conductor | stub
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
const { LANGUAGES } = require('./phrases');
const pricing = require('./pricing');
const voice = require('./voice/session');
const staff = require('./staff');
const sync = require('./sync');
const { createClient } = require('./supabase');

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
  };
}

/** The dialogue behind the voice socket: CARFIX_VOICE_ENGINE = call (default) | conductor | stub. */
function voiceEngine(name = String(process.env.CARFIX_VOICE_ENGINE || 'call').trim().toLowerCase()) {
  if (name === 'stub') return require('./voice/stub-conductor').createConductor;
  if (name === 'conductor') {
    const { createConductorFactory } = require('./voice/conductor');
    const { createAppClient } = require('./voice/app-client');
    const { createAppMock } = require('./voice/app-mock');
    const { createExtractor } = require('./voice/extractor');
    const extractor = createExtractor({ apiKey: config.anthropicKey });
    return createConductorFactory({ app: createAppClient(createAppMock({ seed: 'demo' })), extractor, playbackAcks: true });
  }
  if (name !== 'call') console.warn(`[voice] CARFIX_VOICE_ENGINE="${name}" is not call, conductor or stub; using call.`);
  return require('./voice/call-conductor').createCallConductorFactory();
}

const PAGES = { '/desk': 'desk.html', '/mechanic': 'mechanic.html' };

function serveStatic(req, res, pathname) {
  let relative;
  try {
    relative = pathname === '/' ? 'index.html' : PAGES[pathname] || decodeURIComponent(pathname).replace(/^\/+/, '');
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
    callId: t.callId || p.callId || null,
    state: t.state,
    kind: t.kind,
    urgent: t.urgent,
    lang: t.lang,
    phone: (customer && customer.phone) || null,
    name: (customer && customer.name) || null,
    problem: p.summary || p.problem || (p.job && p.job.name) || null,
    calledAt: p.startedAt || null,
    waitedMs: t.waitedMs,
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
      languages: LANGUAGES,
      brain: config.claudeEnabled ? 'claude' : 'rules',
      speech: config.sarvamEnabled ? 'sarvam' : 'browser',
      limits: budget.status(),
      // Only the cities we book in (CARFIX_SERVICE_CITIES); the sign-up screen adds "Another city".
      cities: pricing.servedCities().map((id) => ({ id, name: pricing.cityName(id) })),
      visitFee: bookings.policy.visitFee,
      staffLocked: Boolean(config.supabaseEnabled || config.staffPasscode),
      // email: Supabase accounts; passcode: the built-in emails with STAFF_PASSCODE; open: your own machine.
      staffAuth: config.supabaseEnabled ? 'email' : config.staffPasscode ? 'passcode' : 'open',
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
      const heard = await speech.transcribe(audio);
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
      const audio = await speech.synthesize(sentence, reply.lang);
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
    if (email && !limits.allow(`email:${email}`, 'login')) throw new HttpError(429, 'Too many sign-in attempts. Wait a minute and try again.');
    return sendJson(res, 200, await staffCall(() => staff.login(email, body.password)));
  }

  if (is('POST', '/api/staff/refresh')) {
    limit(req, 'login');
    const body = await readJson(req);
    return sendJson(res, 200, await staffCall(() => staff.refresh(body.refreshToken)));
  }

  if (is('POST', '/api/staff/logout')) {
    await staff.logout(staffTokenOf(req, url));
    return sendJson(res, 200, { ok: true });
  }

  if (is('GET', '/api/staff/me')) {
    limit(req, 'desk');
    const who = await needStaff(req, url, 'any');
    return sendJson(res, 200, { role: who.role, mechanicId: who.mechanicId || null, displayName: who.displayName || null, email: who.email || null });
  }

  /* ---------- the service desk ---------- */

  if (is('GET', '/api/desk')) {
    limit(req, 'desk');
    await needStaff(req, url, 'desk');
    return sendJson(res, 200, deskOverview());
  }

  if (is('GET', '/api/desk/events')) {
    limit(req, 'desk');
    await needStaff(req, url, 'desk');
    return live.subscribe(req, res, { role: 'desk', headers: SECURITY_HEADERS });
  }

  if (is('POST', '/api/desk/take')) {
    limit(req, 'desk');
    await needStaff(req, url, 'desk');
    const body = await readJson(req);
    const taken = call.takeCall(body.callId);
    if (taken.status === 404) {
      // No longer in memory (a restart): take the saved call, so it leaves "Needs a person".
      const saved = bookings.savedCall(body.callId);
      if (!saved) throw new HttpError(404, 'Call not found');
      if (saved.view.status !== 'handoff') throw new HttpError(409, 'This call was not handed over');
      const agent = { ...saved.view, agentJoinedAt: saved.view.agentJoinedAt || Date.now() };
      bookings.saveCall(agent, saved.customerId);
      return sendJson(res, 200, { agent });
    }
    const result = ok(taken);
    track(result.agent);
    return sendJson(res, 200, result);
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

  m = /^\/api\/desk\/bookings\/(CF\d{4,8})\/assign$/.exec(pathname);
  if (m && req.method === 'POST') {
    limit(req, 'desk');
    await needStaff(req, url, 'desk');
    const body = await readJson(req);
    return sendJson(res, 200, { booking: bookings.deskView(ok(bookings.assignMechanic(m[1], String(body.mechanicId || ''), 'desk')).booking) });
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

  m = /^\/api\/mechanic\/([\w-]{1,80})\/jobs\/(CF\d{4,8})\/(status|final-quote|release|not-here)$/.exec(pathname);
  if (m && req.method === 'POST') {
    limit(req, 'desk'); // staff actions have their own allowance, apart from callers' turns
    await needStaff(req, url, { mechanicId: m[1] });
    const body = await readJson(req);
    const [, mechanicId, id, what] = m;
    const result =
      what === 'status'
        ? bookings.mechanicStatus(id, mechanicId, String(body.status || ''))
        : what === 'release'
          ? bookings.releaseJob(id, mechanicId, body.reason)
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
const voiceGateway = voice.attach(server, { createConductor: voiceEngine(), visitorOf: clientIp });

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
