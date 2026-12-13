'use strict';

// Shared pieces for the voice engine tests: a fake clock, fake ears and mouth,
// a voice socket server on an ephemeral port, and a small WebSocket client.
// Tests never call a real speech provider.

process.env.ANTHROPIC_API_KEY = '';
process.env.SARVAM_API_KEY = '';
process.env.DATABASE_FILE = ':memory:'; // nothing is written to disk
process.env.SUPABASE_SECRET_KEY = ''; // never the real Supabase project: data stays in SQLite
process.env.VOICE_TOKEN_SECRET = process.env.VOICE_TOKEN_SECRET || 'test-secret-for-voice-tokens-0123456789';

const http = require('node:http');
const { attach } = require('../server/voice/session');
const token = require('../server/voice/token');

// Node 22+ has WebSocket built in; Node 20 needs the ws package's client.
const WS = globalThis.WebSocket || require('ws');

/** A clock that only moves when told to. */
function fakeClock(start = 1_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, ms || 0), fn, id });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    /** Move time forward, running each timer that falls due, in order. */
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = [...timers.values()].filter((t) => t.at <= until).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        timers.delete(due.id);
        now = due.at;
        due.fn();
      }
      now = until;
    },
    get pending() {
      return timers.size;
    },
  };
}

/** Ears that record what they hear; tests drive the callbacks. */
function fakeEars() {
  const made = [];
  const createEars = (opts) => {
    const ears = {
      opts,
      frames: [],
      closed: false,
      push(pcm, meta) {
        ears.frames.push({ pcm: Buffer.from(pcm), meta });
      },
      close() {
        ears.closed = true;
      },
    };
    made.push(ears);
    return ears;
  };
  return { createEars, made };
}

/** A mouth that answers every clause with `size` bytes of audio. */
function fakeMouth({ size = 1000, mime = 'audio/mpeg' } = {}) {
  const calls = [];
  return {
    mimes: [mime],
    calls,
    async speak(req) {
      calls.push(req);
      return { audio: Buffer.alloc(size, calls.length % 256), mime };
    },
  };
}

// Server logs are kept, not printed; VOICE_TEST_LOG=1 prints warnings and errors.
const quietLog = () => {
  const lines = [];
  const keep = (level) => (...args) => {
    lines.push(`${level} ${args.join(' ')}`);
    if (process.env.VOICE_TEST_LOG && level !== 'info') console.error(`[${level}]`, ...args);
  };
  return { info: keep('info'), warn: keep('warn'), error: keep('error'), lines };
};

/** A plain http.Server with the voice socket attached, on a free port. */
async function voiceServer(deps = {}) {
  const log = deps.log || quietLog();
  const server = http.createServer((req, res) => res.writeHead(404).end());
  // Tests drive speech by hand, without playing the agent's voice: the echo guard is
  // off unless a test turns it on (test/voice-echo.test.js).
  const gateway = attach(server, { log, ...deps, options: { echoGuard: false, ...(deps.options || {}) } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `ws://127.0.0.1:${server.address().port}`;
  return {
    server,
    gateway,
    log,
    base,
    url: (tok) => `${base}/v1/session?token=${tok}`,
    async close() {
      gateway.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// Each token is a different signed-in customer unless the test names one: one customer
// may have only one live call (a second replaces the first), and tests open many at once.
let customers = 0;
function customerToken(extra = {}, ttl = 60) {
  customers += 1;
  return token.mint({ role: 'customer', sub: `cust-${customers}`, phone: '+919876543210', lang: 'en', direction: 'inbound', ...extra }, ttl);
}

function deskToken(extra = {}, ttl = 60) {
  return token.mint({ role: 'desk', sub: 'desk-asha', lang: 'en', ...extra }, ttl);
}

/**
 * A WebSocket client that keeps every message. take(pred) returns the first
 * message, not taken before, that matches; it waits for one if needed.
 */
function connect(url) {
  const ws = new WS(url);
  ws.binaryType = 'arraybuffer';
  const items = []; // { json } or { binary }
  const waiters = [];
  let closed = null;

  const check = () => {
    for (const w of [...waiters]) {
      const item = items.find((it) => !it.taken && w.pred(it));
      if (item) {
        item.taken = true;
        waiters.splice(waiters.indexOf(w), 1);
        clearTimeout(w.timer);
        w.resolve(item);
      }
    }
  };

  ws.addEventListener('message', (e) => {
    items.push(typeof e.data === 'string' ? { json: JSON.parse(e.data) } : { binary: Buffer.from(e.data) });
    check();
  });
  const closedP = new Promise((resolve) => {
    ws.addEventListener('close', (e) => {
      closed = { code: e.code, reason: e.reason };
      resolve(closed);
    });
  });
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', (e) => reject(new Error(`socket error: ${e.message || 'failed'}`)));
  });
  opened.catch(() => {}); // a refused handshake is checked through `closed`

  const take = (pred, ms = 2000) =>
    new Promise((resolve, reject) => {
      const w = { pred, resolve };
      w.timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(w), 1);
        const seen = items.map((it) => (it.json ? it.json.type : `bin${it.binary.length}`)).join(', ');
        reject(new Error(`timed out waiting for a message; seen: ${seen}`));
      }, ms);
      waiters.push(w);
      check();
    });

  return {
    ws,
    items,
    opened,
    closed: closedP,
    get isClosed() {
      return closed;
    },
    send: (msg) => ws.send(JSON.stringify(msg)),
    sendBinary: (buf) => ws.send(buf),
    /** The next JSON message of this type (and matching an optional test). */
    json: (type, test = () => true, ms) => take((it) => it.json && it.json.type === type && test(it.json), ms).then((it) => it.json),
    /** The next JSON message of any type that passes the test. */
    match: (test, ms) => take((it) => it.json && test(it.json), ms).then((it) => it.json),
    binary: (test = () => true, ms) => take((it) => it.binary && test(it.binary), ms).then((it) => it.binary),
    /** Every JSON message of a type received so far. */
    all: (type) => items.filter((it) => it.json && (!type || it.json.type === type)).map((it) => it.json),
    binaries: () => items.filter((it) => it.binary).map((it) => it.binary),
    close: (code = 1000) => ws.close(code),
  };
}

/** Open a caller's socket and say hello. */
async function callIn(url, hello = {}) {
  const c = connect(url);
  await c.opened;
  c.send({ type: 'hello', v: 1, client: 'web', in: 'pcm16/16000', out: ['audio/mpeg'], echoCancel: true, ...hello });
  return c;
}

/** An UP audio frame: [seq u32][captureMs u32][PCM16]. */
function upFrame(seq, samples = 320, fill = 7) {
  const buf = Buffer.alloc(8 + samples * 2, fill);
  buf.writeUInt32LE(seq, 0);
  buf.writeUInt32LE(seq * 20, 4);
  return buf;
}

/** Wait until a condition holds, polling briefly. */
async function until(test, ms = 2000) {
  const start = Date.now();
  while (!test()) {
    if (Date.now() - start > ms) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = {
  fakeClock,
  fakeEars,
  fakeMouth,
  quietLog,
  voiceServer,
  customerToken,
  deskToken,
  connect,
  callIn,
  upFrame,
  until,
  sleep,
  WS,
};
