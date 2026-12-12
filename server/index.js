'use strict';

/**
 * Web server. Plain Node, one small dependency (the Claude SDK).
 *
 * Three screens: the customer app (/), the service desk (/desk) and the
 * mechanic app (/mechanic). docs/CONTRACT.md lists what the voice engine uses.
 *
 *   GET  /api/health                 {ok, claude, voice}: 'on' when that engine works
 *   GET  /api/config                 brand, languages, cities, which brain and voice are on
 *
 * The customer (header x-customer-token, from sign-up)
 *   POST /api/me                     {phone?, name?, city?, otherCity?} -> {customer, token}; all optional
 *   GET  /api/me                     the customer and their bookings
 *   POST /api/me/details             {phone?, name?}: the number after booking (joins an account with that number)
 *   GET  /api/me/events?token=       live updates (server-sent events), and reminder rings
 *   GET  /api/me/bookings/:id/times  free visit windows: ?from=YYYY-MM-DD&days=7
 *   POST /api/me/bookings/:id/spot   {address?, landmark?, lat?, lng?}
 *   POST /api/me/bookings/:id/time   {date, startHour}
 *   POST /api/me/bookings/:id/cancel
 *   POST /api/me/bookings/:id/decision {decision: approve | decline}  the mechanic's final price
 *   POST /api/me/rings/:id/decline   a reminder call they did not take
 *
 * The call
 *   POST /api/call/start             {lang, ringId?}        -> greeting (a reminder call when ringId is given)
 *   POST /api/call/stt?callId=       16 kHz WAV audio       -> {text, lang}
 *   POST /api/call/turn              {callId, text}         -> next reply
 *   GET  /api/call/speech?callId=&n= the reply as MP3 audio
 *   POST /api/call/hangup            {callId}
 *   GET  /api/call/status?callId=    whether a person has joined a handed-over call
 *
 * Staff (header x-staff-pass when STAFF_PASSCODE is set). Desk people sign in as
 * themselves and then send their own pass (header x-desk-pass) instead.
 *   GET  /api/desk/people            names for the sign-in screen
 *   POST /api/desk/signin            {person, passcode, available} -> {pass, person}
 *   POST /api/desk/status            {status: available | away, awayUntil?}
 *   POST /api/desk/signout
 *   GET  /api/desk                   calls (each handed-over one with who it rings), bookings, the team, numbers
 *   GET  /api/desk/events?desk=      live updates
 *   POST /api/desk/take              {callId}               take a handed-over call: you ring the caller
 *   POST /api/desk/pass              {callId, to}           ring a teammate instead
 *   POST /api/desk/release           {callId}               put it back, untaken
 *   POST /api/desk/close             {callId, outcome, note} finished without a booking
 *   GET  /api/desk/areas?q=&city=    our areas matching what the caller said
 *   GET  /api/desk/times?city=&area=&zone=&from=&days=   windows, and the mechanic the assistant would pick
 *   GET  /api/desk/choices?city=&area=&zone=&date=&hour= every free mechanic for one window
 *   GET  /api/desk/estimate?codes=&segment=&city=        the price range the caller hears
 *   POST /api/desk/book              {callId, codes, car, city, area, spot, note, date, startHour, mechanicId, phone?}
 *   POST /api/desk/teach             {alias, area, city}    a place name for the assistant; a lead approves it
 *   POST /api/desk/aliases           {key, approve}         (desk leads)
 *   POST /api/desk/reassign          {bookingId, mechanicId}
 *   POST /api/desk/reschedule        {bookingId, date, startHour}
 *   GET  /api/desk/analytics?range=  today | week | month
 *   GET  /api/desk/ai                spend and tokens today
 *   GET  /api/desk/routing           who answers each step, and how long it takes
 *   POST /api/desk/remind            {bookingId}            ring the customer's app: the reminder call
 *   POST /api/desk/cancel            {bookingId}
 *   GET  /api/mechanics?city=        mechanics to sign in as
 *   GET  /api/mechanic/:id/jobs      one mechanic's jobs
 *   GET  /api/mechanic/:id/events?pass=
 *   POST /api/mechanic/:id/jobs/:bookingId/accept       {accept: true | false}
 *   POST /api/mechanic/:id/jobs/:bookingId/status       {status: on_the_way | arrived | done}
 *   POST /api/mechanic/:id/jobs/:bookingId/final-quote  {items: [{label, amount}]}
 *
 * API keys are only read on the server and are never sent to the browser.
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

/** The person signed in on this desk screen, or null. */
function personOf(req, url) {
  const p = staff.personFromPass(String(req.headers['x-desk-pass'] || url.searchParams.get('desk') || '').slice(0, 120));
  if (p) staff.seen(p.id);
  return p;
}

function needPerson(req, url) {
  const p = personOf(req, url);
  if (!p) throw new HttpError(401, 'Sign in to the desk.', 'sign_in');
  return p;
}

/** The desk and the mechanic app share one passcode (STAFF_PASSCODE). A desk person's own pass also works. */
function needStaff(req, url) {
  if (personOf(req, url)) return; // also marks them as on the desk
  if (!config.staffPasscode) return;
  const given = Buffer.from(String(req.headers['x-staff-pass'] || url.searchParams.get('pass') || ''));
  const want = Buffer.from(config.staffPasscode);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) throw new HttpError(401, 'Enter the team passcode.', 'passcode');
}

/** A result from bookings.js: { error, status } becomes an error reply. */
function ok(result) {
  if (result && result.error) throw new HttpError(result.status || 409, result.error);
  return result;
}

/** Save the call for the desk's history and tell the screens it changed. */
function track(view) {
  if (view) bookings.saveCall(view, view.customer ? view.customer.id : null);
  return view;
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

  // Who is on the desk, and whose screen each handed-over call rings.
  const now = Date.now();
  const open = calls.filter((c) => c.status === 'handoff' && c.takenBy && !(c.desk && c.desk.outcome) && now - (c.takenBy.at || 0) < 2 * 3600 * 1000);
  const people = staff.team(
    open.map((c) => ({ takenBy: c.takenBy, callId: c.callId, takenAt: c.takenBy.at, caller: (c.customer && c.customer.name) || 'Caller', job: c.job ? c.job.name : null })),
    now,
  );
  for (const c of calls) {
    if (c.status !== 'handoff') continue;
    // The caller may have added their number on the handover screen since.
    if (c.customer && c.customer.id && !c.customer.phone) {
      const fresh = bookings.getCustomer(c.customer.id);
      if (fresh && fresh.phone) c.customer = { ...c.customer, phone: fresh.phone, name: c.customer.name || fresh.name || null };
    }
    c.route = staff.route(c, people, now);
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
    people,
    team: insights.team(people, calls, now),
    today: insights.today(calls, now),
    aliases: bookings.allAliases(),
    jobs: catalogue.jobs.map((j) => ({ code: j.code, name: pricing.jobName(j.code, 'en'), kind: j.kind, where: j.where })),
    cities: catalogue.cities.map((c) => ({ id: c.id, name: c.name.en })),
    ringSeconds: staff.RING_MS / 1000,
    ringBackMinutes: staff.RING_BACK_MS / 60000,
  };
}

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
    return sendJson(res, 200, { ok: true, claude, voice });
  }

  if (is('GET', '/api/config')) {
    return sendJson(res, 200, {
      brand: config.brand,
      languages: LANGUAGES,
      brain: config.claudeEnabled ? 'claude' : 'rules',
      speech: config.sarvamEnabled ? 'sarvam' : 'browser',
      limits: budget.status(),
      cities: catalogue.cities.map((c) => ({ id: c.id, name: c.name.en })),
      visitFee: bookings.policy.visitFee,
      staffLocked: Boolean(config.staffPasscode),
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
    return sendJson(res, 200, { customer: bookings.publicCustomer(c), bookings: bookings.bookingsForCustomer(c.id), ring: bookings.activeRing(c.id) });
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

  let m = /^\/api\/me\/bookings\/(CF\d{4,8})\/(times|spot|time|cancel|decision)$/.exec(pathname);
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

  /* ---------- the service desk ---------- */

  if (is('GET', '/api/desk')) {
    limit(req, 'desk');
    needStaff(req, url);
    return sendJson(res, 200, deskOverview());
  }

  if (is('GET', '/api/desk/events')) {
    limit(req, 'desk');
    needStaff(req, url);
    const person = personOf(req, url);
    if (person) {
      staff.streamOpened(person.id);
      req.on('close', () => staff.streamClosed(person.id));
    }
    return live.subscribe(req, res, { role: 'desk', headers: SECURITY_HEADERS });
  }

  /* ---------- the desk: people ---------- */

  if (is('GET', '/api/desk/people')) {
    limit(req, 'desk');
    return sendJson(res, 200, {
      people: staff.ROSTER.map((p) => ({ id: p.id, name: p.name, speaks: p.speaks.map((l) => staff.LANGUAGE_NAMES[l] || l) })),
      passcode: Boolean(config.staffPasscode),
    });
  }

  if (is('POST', '/api/desk/signin')) {
    limit(req, 'account');
    const body = await readJson(req);
    const person = staff.getPerson(body.person);
    if (!person) throw new HttpError(400, 'Pick your name.');
    if (config.staffPasscode) {
      const given = Buffer.from(String(body.passcode || ''));
      const want = Buffer.from(config.staffPasscode);
      if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) throw new HttpError(401, 'That passcode is not right.', 'passcode');
    }
    staff.signIn(person.id, body.available !== false);
    bookings.events.emit('change', { type: 'people', at: Date.now() });
    return sendJson(res, 200, { pass: staff.passFor(person.id), person: { id: person.id, name: person.name, lead: Boolean(person.lead) } });
  }

  if (is('POST', '/api/desk/status')) {
    limit(req, 'desk');
    const person = needPerson(req, url);
    const body = await readJson(req);
    staff.setStatus(person.id, body.status === 'away' ? 'away' : 'available', Number(body.awayUntil) || null);
    bookings.events.emit('change', { type: 'people', at: Date.now() });
    return sendJson(res, 200, { ok: true });
  }

  if (is('POST', '/api/desk/signout')) {
    limit(req, 'desk');
    const person = personOf(req, url);
    if (person) staff.signOut(person.id);
    bookings.events.emit('change', { type: 'people', at: Date.now() });
    return sendJson(res, 200, { ok: true });
  }

  /* ---------- the desk: handed-over calls ---------- */

  if (is('POST', '/api/desk/take')) {
    limit(req, 'desk');
    needStaff(req, url);
    const person = personOf(req, url) || { id: 'desk', name: 'The desk' };
    const body = await readJson(req);
    const agent = onHandedCall(String(body.callId || ''), (rec) => call.deskMoves.take(rec, person));
    return sendJson(res, 200, { agent });
  }

  if (is('POST', '/api/desk/pass')) {
    limit(req, 'desk');
    const person = needPerson(req, url);
    const body = await readJson(req);
    const to = staff.getPerson(body.to);
    if (!to || to.id === person.id) throw new HttpError(400, 'Pick a teammate.');
    const agent = onHandedCall(String(body.callId || ''), (rec) => call.deskMoves.pass(rec, person, to));
    return sendJson(res, 200, { agent });
  }

  if (is('POST', '/api/desk/release')) {
    limit(req, 'desk');
    const person = needPerson(req, url);
    const body = await readJson(req);
    const agent = onHandedCall(String(body.callId || ''), (rec) => call.deskMoves.release(rec, person));
    return sendJson(res, 200, { agent });
  }

  if (is('POST', '/api/desk/close')) {
    limit(req, 'desk');
    const person = needPerson(req, url);
    const body = await readJson(req);
    const OUTCOMES = ['no_booking', 'no_answer', 'not_car', 'duplicate', 'call_later'];
    const outcome = OUTCOMES.includes(body.outcome) ? body.outcome : 'no_booking';
    const agent = onHandedCall(String(body.callId || ''), (rec) => call.deskMoves.close(rec, person, outcome, body.note));
    staff.callFinished(person.id);
    return sendJson(res, 200, { agent });
  }

  if (is('GET', '/api/desk/areas')) {
    limit(req, 'desk');
    needPerson(req, url);
    const city = q('city') || null;
    if (!q('q')) return sendJson(res, 200, { areas: city ? bookings.cityAreas(city) : [], covers: null });
    return sendJson(res, 200, bookings.searchAreas(q('q').slice(0, 60), city));
  }

  if (is('GET', '/api/desk/times')) {
    limit(req, 'desk');
    needPerson(req, url);
    return sendJson(res, 200, bookings.deskWindows({ city: q('city'), area: areaFrom(q), from: q('from') || null, days: Number(q('days')) || 2 }));
  }

  if (is('GET', '/api/desk/estimate')) {
    limit(req, 'desk');
    needPerson(req, url);
    const codes = q('codes').split(',').filter(Boolean).slice(0, 3);
    return sendJson(res, 200, { estimate: bookings.estimate({ codes, segment: q('segment') || undefined, city: q('city') }) });
  }

  if (is('GET', '/api/desk/choices')) {
    limit(req, 'desk');
    needPerson(req, url);
    return sendJson(res, 200, { mechanics: bookings.mechanicChoices({ city: q('city'), area: areaFrom(q), date: q('date'), startHour: Number(q('hour')), exceptBookingId: q('booking') || null }) });
  }

  if (is('POST', '/api/desk/book')) {
    limit(req, 'desk');
    const person = needPerson(req, url);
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
    staff.callFinished(person.id);
    return sendJson(res, 200, { booking: bookings.deskView(b), agent });
  }

  if (is('POST', '/api/desk/teach')) {
    limit(req, 'desk');
    const person = needPerson(req, url);
    const body = await readJson(req);
    return sendJson(res, 200, ok(bookings.teachArea({ alias: body.alias, area: body.area, city: body.city, by: person.name })));
  }

  if (is('POST', '/api/desk/aliases')) {
    limit(req, 'desk');
    const person = needPerson(req, url);
    if (!person.lead) throw new HttpError(403, 'A desk lead approves these.');
    const body = await readJson(req);
    return sendJson(res, 200, ok(bookings.approveAlias(body.key, person.name, body.approve !== false)));
  }

  if (is('POST', '/api/desk/reassign')) {
    limit(req, 'desk');
    const person = needPerson(req, url);
    const body = await readJson(req);
    return sendJson(res, 200, { booking: bookings.deskView(ok(bookings.reassign(String(body.bookingId || ''), String(body.mechanicId || ''), person.name)).booking) });
  }

  if (is('POST', '/api/desk/reschedule')) {
    limit(req, 'desk');
    needPerson(req, url);
    const body = await readJson(req);
    return sendJson(res, 200, { booking: bookings.deskView(ok(bookings.reschedule(String(body.bookingId || ''), { date: body.date, startHour: Number(body.startHour) }, 'desk')).booking) });
  }

  /* ---------- the desk: numbers ---------- */

  if (is('GET', '/api/desk/analytics')) {
    limit(req, 'desk');
    needPerson(req, url);
    return sendJson(res, 200, insights.analytics(['today', 'week', 'month'].includes(q('range')) ? q('range') : 'week'));
  }

  if (is('GET', '/api/desk/ai')) {
    limit(req, 'desk');
    needPerson(req, url);
    return sendJson(res, 200, insights.aiCost());
  }

  if (is('GET', '/api/desk/routing')) {
    limit(req, 'desk');
    needPerson(req, url);
    return sendJson(res, 200, insights.routing());
  }

  if (is('POST', '/api/desk/remind')) {
    limit(req, 'desk');
    needStaff(req, url);
    const body = await readJson(req);
    const result = ok(bookings.ring(String(body.bookingId || ''), 'desk'));
    return sendJson(res, 200, { ring: result.ring, online: live.isOnline(result.ring.customerId) });
  }

  if (is('POST', '/api/desk/cancel')) {
    limit(req, 'desk');
    needStaff(req, url);
    const body = await readJson(req);
    return sendJson(res, 200, { booking: bookings.deskView(ok(bookings.cancel(String(body.bookingId || ''), 'desk')).booking) });
  }

  /* ---------- the mechanic ---------- */

  if (is('GET', '/api/mechanics')) {
    limit(req, 'desk');
    needStaff(req, url);
    return sendJson(res, 200, { mechanics: bookings.mechanicList(q('city') || null) });
  }

  m = /^\/api\/mechanic\/([\w-]{1,80})\/(jobs|events)$/.exec(pathname);
  if (m && req.method === 'GET') {
    limit(req, 'desk');
    needStaff(req, url);
    const mech = bookings.getMechanic(m[1]);
    if (!mech) throw new HttpError(404, 'Mechanic not found');
    if (m[2] === 'events') return live.subscribe(req, res, { role: 'mechanic', id: mech.id, headers: SECURITY_HEADERS });
    const card = bookings.mechanicList(mech.city).find((x) => x.id === mech.id);
    return sendJson(res, 200, { mechanic: card, jobs: bookings.bookingsForMechanic(mech.id) });
  }

  m = /^\/api\/mechanic\/([\w-]{1,80})\/jobs\/(CF\d{4,8})\/(status|final-quote|accept)$/.exec(pathname);
  if (m && req.method === 'POST') {
    limit(req, 'desk'); // staff actions have their own allowance, apart from callers' turns
    needStaff(req, url);
    const body = await readJson(req);
    const [, mechanicId, id, what] = m;
    const result =
      what === 'status'
        ? bookings.mechanicStatus(id, mechanicId, String(body.status || ''))
        : what === 'accept'
          ? bookings.acceptJob(id, mechanicId, body.accept !== false)
          : bookings.sendFinalQuote(id, mechanicId, body.items);
    return sendJson(res, 200, { job: bookings.mechanicView(ok(result).booking) });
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

// Every change reaches the screens that may see it.
bookings.events.on('change', live.publish);

// A reminder rings the customer's app a few hours before the visit, if the
// app is open. Otherwise the desk sees "reminder due" and can ring it.
function ringDueReminders() {
  for (const b of bookings.dueReminders()) if (live.isOnline(b.customer.id)) bookings.ring(b.id, 'auto');
}

function start(port = config.port) {
  setInterval(ringDueReminders, 60 * 1000).unref();
  if (!config.staffPasscode) console.warn('[server] STAFF_PASSCODE is not set: the service desk and mechanic screens are open to anyone with the link.');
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

if (require.main === module) {
  start();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
}

module.exports = { server, start };
