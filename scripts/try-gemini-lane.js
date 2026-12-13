#!/usr/bin/env node
'use strict';

/**
 * One live end-to-end check of the Gemini lane (CARFIX_VOICE_ENGINE=gemini) through
 * the real voice socket. Spends a little: one Gemini Live session per clip, and Sarvam
 * text to speech once per clip if the clip is not on disk yet.
 *
 *   CARFIX_ENV_FILE=/path/to/.env node scripts/try-gemini-lane.js [--clips en1,ta3,qhi] [--model gemini-4-live]
 *
 * The server runs in this process (server/index.js) on a free port, with an in-memory
 * database and no Supabase, so nothing real is written. Per clip, on a fresh call:
 *   hello (able to play the stream) -> Gemini's greeting -> after it has "played", the
 *   clip at real-time pace in 100 ms frames, then silence (an open microphone) until
 *   the reply is done or 25 s.
 * Reported per clip: ms from the end of the caller's speech to the first reply audio
 * frame on the socket, the tools Gemini called (with what our code answered), the
 * reply captions and the caller transcript, and any switch to the cascade.
 * Caller audio is SYNTHETIC (Sarvam TTS of scripts/bench-stt.js's lines). Keys are
 * read from CARFIX_ENV_FILE (default ./.env) and never printed.
 * Results: a table, and bench/gemini-lane-<date>.json.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

// Nothing real is written: set before any .env is read (loadEnvFile never overrides).
Object.assign(process.env, {
  CARFIX_VOICE_ENGINE: 'gemini',
  DATABASE_FILE: ':memory:',
  SUPABASE_URL: '',
  SUPABASE_SECRET_KEY: '',
  SUPABASE_PUBLISHABLE_KEY: '',
  ANTHROPIC_API_KEY: '', // the cascade backup uses the rules only here
});
// The decided model unless --model says otherwise (a .env may name another for benchmarks).
process.env.GEMINI_LIVE_MODEL = (() => {
  const i = process.argv.indexOf('--model');
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : 'gemini-4-live';
})();
const envFile = process.env.CARFIX_ENV_FILE || path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
if (!process.env.GEMINI_API_KEY) {
  console.error(`No GEMINI_API_KEY (looked in ${envFile}).`);
  process.exit(1);
}

const WebSocket = require('ws');
const { LINES, speechEndMs } = require('./bench-stt');

const RATE = 16000;
const FRAME_MS = 100;
const FRAME_BYTES = FRAME_MS * 32;
const REPLY_TIMEOUT_MS = 25000;
const QUIET_AFTER_REPLY_MS = 2500;
const CLIP_DIRS = [path.join(ROOT, 'bench', 'stt-audio'), process.env.CARFIX_CLIP_DIR || path.join(os.tmpdir(), 'carfix-stt-audio')];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

/** A clip as 16 kHz PCM16: from disk, or made once with Sarvam TTS (ffmpeg converts it). */
async function clip(line) {
  for (const dir of CLIP_DIRS) {
    const f = path.join(dir, `${line.id}.pcm`);
    if (fs.existsSync(f)) return fs.readFileSync(f);
  }
  const dir = CLIP_DIRS[1];
  fs.mkdirSync(dir, { recursive: true });
  const { synthesize } = require('../server/speech');
  const { data } = await synthesize(line.ref, line.lang);
  const mp3 = path.join(dir, `${line.id}.mp3`);
  fs.writeFileSync(mp3, data);
  const pcm = path.join(dir, `${line.id}.pcm`);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', mp3, '-ac', '1', '-ar', String(RATE), '-f', 's16le', pcm]);
  return fs.readFileSync(pcm);
}

// Every tool call our code answered, in order (wrapped before the server loads the lane).
const toolLog = [];
const laneTools = require('../server/voice/lane-tools');
const realCreate = laneTools.createLaneTools;
laneTools.createLaneTools = (opts) => {
  const t = realCreate(opts);
  const run = t.run;
  t.run = (name, args) => {
    const result = run(name, args);
    toolLog.push({ callId: opts.callId, name, args, result, at: performance.now() });
    return result;
  };
  return t;
};

function upFrame(seq, pcm) {
  const head = Buffer.alloc(8);
  head.writeUInt32LE(seq, 0);
  head.writeUInt32LE(seq * FRAME_MS, 4);
  return Buffer.concat([head, pcm]);
}

async function runClip(port, voice, line, pcm) {
  const lang = line.tanglish || line.lang === 'ta' ? 'ta' : line.lang === 'hi' ? 'hi' : 'en';
  const s = voice.createSession({ role: 'customer', sub: `anon-try-${line.id}-${Date.now()}`, lang, direction: 'inbound' });
  const ws = new WebSocket(`ws://127.0.0.1:${port}${s.wsPath}`);
  const r = { clip: line.id, callerLang: line.tanglish ? 'ta (Tanglish)' : line.lang, said: line.ref, lanes: [], captions: [], callerFinal: [], states: [] };
  const audio = []; // { at, bytes, genId }
  let lastActivity = performance.now();
  let ended = null;
  ws.on('message', (data, isBinary) => {
    const at = performance.now();
    if (isBinary) {
      audio.push({ at, bytes: data.length - 8, genId: data.readUInt32LE(4) });
      lastActivity = at;
      return;
    }
    const m = JSON.parse(String(data));
    if (m.type === 'lane') r.lanes.push(`${m.value}:${m.reason}`);
    if (m.type === 'say') {
      r.captions.push({ at, genId: m.genId, lane: m.lane, text: m.clauses.map((c) => c.text).join(' ') });
      lastActivity = at;
    }
    if (m.type === 'final') r.callerFinal.push(m.text);
    if (m.type === 'state') r.states.push({ at, value: m.value });
    if (m.type === 'ended') ended = m;
  });
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  const t0 = performance.now();
  ws.send(JSON.stringify({ type: 'hello', v: 1, client: 'web', in: 'pcm16/16000', out: ['audio/mpeg', 'audio/pcm;rate=16000'], echoCancel: true }));

  // The open microphone: silence, or the clip once `pending` is set.
  let seq = 0;
  let pending = null;
  let speechEndAt = null;
  let mic = true;
  const pump = (async () => {
    const start = performance.now();
    for (let i = 0; mic; i++) {
      const wait = start + i * FRAME_MS - performance.now();
      if (wait > 0) await sleep(wait);
      let chunk = Buffer.alloc(FRAME_BYTES);
      if (pending) {
        chunk = pending.pcm.subarray(pending.off, pending.off + FRAME_BYTES);
        if (chunk.length < FRAME_BYTES) chunk = Buffer.concat([chunk, Buffer.alloc(FRAME_BYTES - chunk.length)]);
        pending.off += FRAME_BYTES;
        if (speechEndAt === null && pending.off >= pending.endOff) speechEndAt = performance.now();
        if (pending.off >= pending.pcm.length) pending = null;
      }
      if (ws.readyState === 1) ws.send(upFrame(seq++, chunk));
    }
  })();

  // The greeting: wait for its audio, then for as long as it takes to play.
  const until = async (test, ms) => {
    const end = performance.now() + ms;
    while (!test() && performance.now() < end && !ended) await sleep(20);
    return test();
  };
  await until(() => audio.length > 0, 12000);
  r.greetFirstAudioMs = audio.length ? Math.round(audio[0].at - t0) : null;
  await until(() => r.states.some((x) => x.value === 'listening' && x.at > (audio[0] ? audio[0].at : 0)), 12000);
  const greetBytes = audio.reduce((n, a) => n + a.bytes, 0);
  const greetPlayMs = greetBytes / 32;
  await sleep(Math.max(0, audio.length ? audio[0].at + greetPlayMs + 300 - performance.now() : 0));
  r.greeting = r.captions.map((c) => c.text).join(' ');
  const greetCaptions = r.captions.length;
  const toolsBefore = toolLog.length;
  const audioBefore = audio.length;

  // The caller speaks.
  pending = { pcm, off: 0, endOff: speechEndMs(pcm) * 32 };
  await until(() => speechEndAt !== null, 20000);
  await until(() => audio.length > audioBefore && audio.at(-1).at > speechEndAt, REPLY_TIMEOUT_MS);
  // The reply (and any tool round trips) until it goes quiet.
  await until(() => performance.now() - lastActivity > QUIET_AFTER_REPLY_MS, REPLY_TIMEOUT_MS);
  mic = false;
  await pump;

  const after = audio.filter((a) => speechEndAt !== null && a.at > speechEndAt);
  r.firstReplyAudioMs = after.length ? Math.round(after[0].at - speechEndAt) : null;
  r.replyAudioSec = +(after.reduce((n, a) => n + a.bytes, 0) / 32000).toFixed(2);
  const tools = toolLog.slice(toolsBefore);
  r.tools = tools.map((t) => ({
    name: t.name,
    args: t.args,
    atMs: speechEndAt ? Math.round(t.at - speechEndAt) : null,
    result: Object.fromEntries(Object.entries(t.result || {}).filter(([k]) => k !== 'action')),
  }));
  r.reply = r.captions.slice(greetCaptions).map((c) => c.text).join(' ');
  r.replyLane = [...new Set(r.captions.slice(greetCaptions).map((c) => c.lane))].join(',');
  r.cascade = r.lanes.filter((l) => l.startsWith('cascade:') && !l.endsWith(':ok'));
  ws.send(JSON.stringify({ type: 'hangup' }));
  await sleep(200);
  ws.close();
  const { captions, states, ...row } = r;
  return row;
}

async function main() {
  const ids = arg('clips', 'en1,ta3,qhi').split(',');
  const lines = ids.map((id) => LINES.find((l) => l.id === id)).filter(Boolean);
  const pcms = {};
  for (const l of lines) pcms[l.id] = await clip(l);

  const app = require('../server/index');
  const server = await app.start(0); // a free port
  const port = server.address().port;
  console.log(`\nServer on :${port}, CARFIX_VOICE_ENGINE=gemini, model ${process.env.GEMINI_LIVE_MODEL || 'gemini-4-live'}. Caller audio is SYNTHETIC (Sarvam TTS).\n`);
  const rows = [];
  for (const l of lines) {
    const r = await runClip(port, app.voice, l, pcms[l.id]);
    rows.push(r);
    console.log(`== ${r.clip} [${r.callerLang}] "${r.said}"`);
    console.log(`   greeting first audio ${r.greetFirstAudioMs} ms after hello: ${r.greeting}`);
    console.log(`   heard: ${r.callerFinal.join(' | ') || '–'}`);
    console.log(`   first reply audio ${r.firstReplyAudioMs} ms after the end of speech; ${r.replyAudioSec} s of reply audio`);
    console.log(`   tools: ${r.tools.map((t) => `${t.name}(${JSON.stringify(t.args)})@${t.atMs}ms -> ${JSON.stringify(t.result).slice(0, 160)}`).join('\n          ') || 'none'}`);
    console.log(`   reply [${r.replyLane}]: ${r.reply}`);
    if (r.cascade.length) console.log(`   CASCADE: ${r.cascade.join(', ')}`);
    console.log('');
  }
  const date = new Date().toISOString().slice(0, 10);
  const out = path.join(ROOT, 'bench', `gemini-lane-${date}.json`);
  fs.writeFileSync(out, JSON.stringify({ date: new Date().toISOString(), note: 'scripts/try-gemini-lane.js: the real voice socket, CARFIX_VOICE_ENGINE=gemini, synthetic caller audio. Times in ms.', model: process.env.GEMINI_LIVE_MODEL || 'gemini-4-live', clips: rows }, null, 2));
  console.log(`Saved ${path.relative(ROOT, out)}`);
  await app.stop({ flushMs: 0 });
  process.exit(0);
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
