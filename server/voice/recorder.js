'use strict';

/**
 * Test-call recorder: one JSON line per thing that happens on a voice call, so a live
 * test session can be read back and reported on (scripts/voice-report.js).
 *
 * On only with VOICE_TEST_LOG=1. It writes the caller's words to disk, so it is for
 * your own machine during testing, never a public host. Files go to
 * logs/voice-tests/YYYY-MM-DD/<callId>.jsonl (logs/ is not committed).
 *
 * It wraps the conductor factory instead of changing the session: everything the
 * session hands the conductor (finals, playback, silence, long turns, queue) and
 * everything the conductor sends back (say, state, events) is written down, plus
 * the session's own call events (call.timing per turn, ignored echo).
 *
 *   const rec = createRecorder();               // null when VOICE_TEST_LOG is off
 *   attach(server, { createConductor: rec ? rec.wrap(factory) : factory, onCallEvent: rec && rec.onCallEvent });
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', 'logs', 'voice-tests');
const HOOKS = ['start', 'onPartial', 'onFinal', 'onPlayback', 'onSilence', 'onQueue', 'onLongTurn', 'onDtmf', 'pause', 'resume', 'end'];

function enabled(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env.VOICE_TEST_LOG || ''));
}

function createRecorder({ env = process.env, root = ROOT, now = () => Date.now() } = {}) {
  if (!enabled(env)) return null;
  const files = new Map(); // callId -> path

  function fileFor(callId) {
    let f = files.get(callId);
    if (!f) {
      const day = new Date(now()).toISOString().slice(0, 10);
      const dir = path.join(root, day);
      fs.mkdirSync(dir, { recursive: true });
      f = path.join(dir, `${String(callId).replace(/[^\w-]/g, '_')}.jsonl`);
      files.set(callId, f);
    }
    return f;
  }

  function write(callId, kind, data) {
    if (!callId) return;
    try {
      fs.appendFileSync(fileFor(callId), `${JSON.stringify({ t: now(), kind, ...data })}\n`);
    } catch (err) {
      console.error(`[recorder] ${err.message}`);
    }
  }

  /** The conductor factory, with every call in and out written down. */
  function wrap(factory) {
    return function createConductor(ctx = {}) {
      const callId = ctx.callId;
      const emit = ctx.emit;
      const conductor = factory({
        ...ctx,
        emit(msg) {
          // Other events reach onCallEvent through the session; call.view does not, so it is written here.
          if (msg && msg.type !== 'event') write(callId, 'out', { msg });
          else if (msg && msg.name === 'call.view') write(callId, 'view', { data: msg.data });
          return emit && emit(msg);
        },
      });
      write(callId, 'call', { session: { lang: ctx.session && ctx.session.lang, direction: ctx.session && ctx.session.direction } });
      for (const hook of HOOKS) {
        if (typeof conductor[hook] !== 'function') continue;
        const original = conductor[hook].bind(conductor);
        conductor[hook] = (...args) => {
          if (hook !== 'onPartial') write(callId, 'in', { hook, args: args.map(slim) });
          return original(...args);
        };
      }
      return conductor;
    };
  }

  function onCallEvent(callId, { name, data } = {}) {
    write(callId, 'session', { name, data });
  }

  return { wrap, onCallEvent, root };
}

/** Arguments small enough to log: no audio buffers, no functions. */
function slim(v) {
  if (v == null || typeof v !== 'object') return v;
  if (Buffer.isBuffer(v) || ArrayBuffer.isView(v)) return `<${v.length} bytes>`;
  const out = {};
  for (const [k, x] of Object.entries(v)) if (typeof x !== 'function') out[k] = Buffer.isBuffer(x) ? `<${x.length} bytes>` : x;
  return out;
}

module.exports = { createRecorder, enabled };
