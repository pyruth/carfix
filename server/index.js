'use strict';

/**
 * Web server. Plain Node, one small dependency (the Claude SDK).
 *
 *   GET  /api/health                 {"ok": true}
 *   GET  /api/config                 brand, languages, which brain and voice are on
 *   POST /api/call/start             {lang, deskId}         -> greeting
 *   POST /api/call/stt?callId=       16 kHz WAV audio       -> {text, lang}
 *   POST /api/call/turn              {callId, text}         -> next reply
 *   GET  /api/call/speech?callId=&n= the reply as MP3 audio
 *   POST /api/call/hangup            {callId}
 *   GET  /api/call/inbox?callId=     messages on the caller's phone
 *   POST /api/call/decision          {callId, decision}     approve or decline the final quote
 *   GET  /api/desk                   calls for this desk (header x-desk-id)
 *   GET  /api/desk/draft?callId=     a starting final quote for the mechanic
 *   POST /api/desk/take              {callId}               a person takes a handed-over call
 *   POST /api/desk/final-quote       {callId, items}
 *
 * API keys are only read on the server and are never sent to the browser.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const call = require('./call');
const speech = require('./speech');
const limits = require('./limits');
const budget = require('./budget');
const { LANGUAGES } = require('./phrases');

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
  'permissions-policy': 'microphone=(self), camera=(), geolocation=()',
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

function serveStatic(req, res, pathname) {
  let relative;
  try {
    relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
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

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;
  const q = (name) => url.searchParams.get(name) || '';
  const is = (method, p) => req.method === method && pathname === p;

  if (is('GET', '/api/health')) return sendJson(res, 200, { ok: true });

  if (is('GET', '/api/config')) {
    return sendJson(res, 200, {
      brand: config.brand,
      languages: LANGUAGES,
      brain: config.claudeEnabled ? 'claude' : 'rules',
      speech: config.sarvamEnabled ? 'sarvam' : 'browser',
      limits: budget.status(),
    });
  }

  /* ---------- the call ---------- */

  if (is('POST', '/api/call/start')) {
    limit(req, 'start');
    const body = await readJson(req);
    return sendJson(res, 200, call.startCall({ lang: String(body.lang || 'en'), deskId: body.deskId, visitor: clientIp(req) }));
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
    const a = result.agent;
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
    const agent = call.hangUp(body.callId);
    return agent ? sendJson(res, 200, { agent }) : sendJson(res, 404, { error: 'Call not found' });
  }

  if (is('GET', '/api/call/inbox')) {
    limit(req, 'desk');
    const result = call.inboxFor(q('callId'));
    return result ? sendJson(res, 200, result) : sendJson(res, 404, { error: 'Call not found' });
  }

  if (is('POST', '/api/call/decision')) {
    limit(req, 'turn');
    const body = await readJson(req);
    const result = call.decide(body.callId, body.decision === 'approve' ? 'approve' : 'decline');
    if (result.error) throw new HttpError(result.status, result.error);
    return sendJson(res, 200, result);
  }

  /* ---------- the service desk ---------- */

  if (is('GET', '/api/desk')) {
    limit(req, 'desk');
    return sendJson(res, 200, call.deskList(deskIdOf(req)));
  }

  if (is('GET', '/api/desk/draft')) {
    limit(req, 'desk');
    const items = call.draftFinalQuote(q('callId'), deskIdOf(req));
    return items ? sendJson(res, 200, { items }) : sendJson(res, 404, { error: 'No booking to quote' });
  }

  if (is('POST', '/api/desk/take')) {
    limit(req, 'turn');
    const body = await readJson(req);
    const result = call.takeCall(body.callId, deskIdOf(req));
    if (result.error) throw new HttpError(result.status, result.error);
    return sendJson(res, 200, result);
  }

  if (is('POST', '/api/desk/final-quote')) {
    limit(req, 'turn');
    const body = await readJson(req);
    const result = call.sendFinalQuote(body.callId, deskIdOf(req), body.items);
    if (result.error) throw new HttpError(result.status, result.error);
    return sendJson(res, 200, result);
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

function start(port = config.port) {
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
      resolve(server);
    });
  });
}

if (require.main === module) {
  start();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
}

module.exports = { server, start };
