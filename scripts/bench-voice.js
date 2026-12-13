#!/usr/bin/env node
'use strict';

/**
 * Voice latency benchmark: how long a caller waits, from the moment they stop
 * speaking to the first sound of the reply, over the real voice socket.
 *
 *   node scripts/bench-voice.js [--url http://localhost:3000] [--langs en,ta] [--runs 1]
 *                               [--label baseline] [--target 800] [--pass <staff passcode>]
 *   node scripts/bench-voice.js --compare a.json b.json
 *
 * Without --url it starts the app on a spare port (in-memory database, EVENT_MODE)
 * and stops it at the end. Speed switches in your shell's environment (for example
 * CARFIX_FAST_RULES=1) reach that app. With --url it tests that server, network included.
 *
 * The caller is recorded audio (bench/clips/<lang>/<id>.wav) sent at real-time pace as a
 * browser sends it: 16 kHz mono PCM16 in 60 ms frames, silence between lines. The script
 * of each call is bench/lines.json. A clip that is missing is made once with Sarvam text
 * to speech and kept. See bench/README.md.
 *
 * Per caller turn, on this machine's clock:
 *   stopped      the last frame of the clip that carries speech was sent
 *   final        the turn was handed to the agent (`state processing`; else the last `final`)
 *   say          the reply's `say` arrived
 *   firstAudio   the reply's first audio chunk arrived
 *   endpoint = final - stopped     think = say - final     voice = firstAudio - say
 *   total = firstAudio - stopped   (the number the target is about)
 */

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BENCH = path.join(ROOT, 'bench');
const STAGES = ['endpoint', 'think', 'voice', 'total'];
const RATE = 16000;
const FRAME_MS = 60;
const FRAME_SAMPLES = (RATE * FRAME_MS) / 1000; // 960
const SPEECH_RMS = 330; // about -40 dBFS: a frame louder than this carries speech

/* ---------- arguments ---------- */

const USAGE = `Usage: node scripts/bench-voice.js [options]
  --url <base>        server to test (default: start the app here on a spare port)
  --langs en,ta       languages from bench/lines.json (default: all)
  --runs <n>          times to play each scripted call (default 1)
  --label <name>      name for the result file (default "run")
  --target <ms>       the reply-time target (default 800)
  --pass <passcode>   staff passcode, to read GET /api/voice/timing (local runs set their own)
  --gap <ms>          the caller's pause after a reply finishes playing (default 600)
  --lines <file>      the script (default bench/lines.json)
  --clips <dir>       the clips (default bench/clips)
  --out <dir>         where results go (default bench/results)
  --compare a.json b.json   print two results side by side
  --help`;

/** The developer panel's lines from every call of this run (when the server sends them). */
const DEV_LOG = [];

function parseArgs(argv) {
  const opts = { url: null, langs: null, runs: 1, label: 'run', target: 800, pass: null, gap: 600, lines: null, clips: null, out: null, compare: null, help: false };
  const need = (i, name) => {
    if (i >= argv.length || String(argv[i]).startsWith('--')) throw new Error(`${name} needs a value`);
    return argv[i];
  };
  const positive = (v, name) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let inline = null;
    if (arg.startsWith('--') && arg.includes('=')) [arg, inline] = [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)];
    const value = () => (inline !== null ? inline : need(++i, arg));
    switch (arg) {
      case '--url':
        opts.url = value().replace(/\/+$/, '');
        if (!/^https?:\/\//.test(opts.url)) throw new Error('--url must start with http:// or https://');
        break;
      case '--langs':
        opts.langs = value().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case '--runs':
        opts.runs = Math.round(positive(value(), '--runs'));
        break;
      case '--label':
        opts.label = value().replace(/[^\w.-]+/g, '-').slice(0, 60) || 'run';
        break;
      case '--target':
        opts.target = positive(value(), '--target');
        break;
      case '--pass':
        opts.pass = value();
        break;
      case '--gap':
        opts.gap = positive(value(), '--gap');
        break;
      case '--lines':
        opts.lines = value();
        break;
      case '--clips':
        opts.clips = value();
        break;
      case '--out':
        opts.out = value();
        break;
      case '--compare': {
        const a = inline !== null ? inline : need(++i, arg);
        const b = need(++i, arg);
        opts.compare = [a, b];
        break;
      }
      case '--help':
      case '-h':
        opts.help = true;
        break;
      default:
        throw new Error(`unknown option ${arg}`);
    }
  }
  return opts;
}

/* ---------- numbers ---------- */

const sortNum = (list) => list.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);

function median(list) {
  const s = sortNum(list);
  if (!s.length) return null;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Nearest-rank percentile (as server/voice/timing.js). */
function percentile(list, p) {
  const s = sortNum(list);
  if (!s.length) return null;
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

function summarize(list) {
  const s = sortNum(list);
  if (!s.length) return { n: 0, median: null, p95: null, best: null, worst: null };
  return { n: s.length, median: median(s), p95: percentile(s, 95), best: s[0], worst: s[s.length - 1] };
}

/**
 * The stages of one turn from its moments (ms on one clock; missing ones null).
 * `handed` is `state processing`; without it the last `final` stands for it.
 */
function stagesOf(at) {
  const d = (a, b) => (a != null && b != null ? Math.round(b - a) : null);
  const final = at.handed != null ? at.handed : at.lastFinal;
  return {
    endpoint: d(at.stopped, final),
    think: d(final, at.say),
    voice: d(at.say, at.firstAudio),
    total: d(at.stopped, at.firstAudio),
    // Finer detail, kept in the JSON:
    stt: d(at.stopped, at.lastFinal), // speech to text's last piece
    hold: d(at.lastFinal, at.handed), // the turn merger's wait
    playable: d(at.stopped, at.firstPlayable), // first clause complete: when a browser can decode and play it
  };
}

/* ---------- words ---------- */

const words = (text) =>
  String(text || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);

/**
 * How well what was heard matches what the clip says: the longest run of words in
 * order that both share, over the longer of the two (1 = identical, 0 = nothing).
 */
function wordMatch(expected, heard) {
  const a = words(expected);
  const b = words(heard);
  if (!a.length && !b.length) return 1;
  if (!a.length || !b.length) return 0;
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const row = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) row[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], row[j - 1]);
    prev = row;
  }
  return Math.round((prev[b.length] / Math.max(a.length, b.length)) * 1000) / 1000;
}

/* ---------- audio files ---------- */

/** A WAV file as 16 kHz mono PCM16 (any PCM or float WAV is converted). */
function readWav(buf) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  let fmt = null;
  let data = null;
  for (let p = 12; p + 8 <= buf.length; ) {
    const id = buf.toString('ascii', p, p + 4);
    let size = buf.readUInt32LE(p + 4);
    const start = p + 8;
    if (start + size > buf.length) size = buf.length - start; // streamed files may not know their length
    if (id === 'fmt ') {
      let format = buf.readUInt16LE(start);
      if (format === 0xfffe && size >= 26) format = buf.readUInt16LE(start + 24); // WAVE_FORMAT_EXTENSIBLE
      fmt = { format, channels: buf.readUInt16LE(start + 2), rate: buf.readUInt32LE(start + 4), bits: buf.readUInt16LE(start + 14) };
    } else if (id === 'data') {
      data = buf.subarray(start, start + size);
      break;
    }
    p = start + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('WAV file without fmt or data');
  const { format, channels, rate, bits } = fmt;
  const bytes = bits / 8;
  const frames = Math.floor(data.length / (bytes * channels));
  const read = (offset) => {
    if (format === 3 && bits === 32) return data.readFloatLE(offset);
    if (format !== 1) throw new Error(`unsupported WAV format ${format}/${bits}`);
    if (bits === 16) return data.readInt16LE(offset) / 32768;
    if (bits === 24) return data.readIntLE(offset, 3) / 8388608;
    if (bits === 32) return data.readInt32LE(offset) / 2147483648;
    if (bits === 8) return (data[offset] - 128) / 128;
    throw new Error(`unsupported WAV bit depth ${bits}`);
  };
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += read((i * channels + c) * bytes);
    mono[i] = sum / channels;
  }
  const out = rate === RATE ? mono : resample(mono, rate, RATE);
  const pcm = new Int16Array(out.length);
  for (let i = 0; i < out.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(out[i] * 32767)));
  return pcm;
}

/** Linear resampling: plenty for speech recognition. */
function resample(samples, from, to) {
  const n = Math.floor((samples.length * to) / from);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * from) / to;
    const j = Math.floor(x);
    const f = x - j;
    out[i] = (samples[j] || 0) * (1 - f) + (samples[j + 1] !== undefined ? samples[j + 1] : samples[j] || 0) * f;
  }
  return out;
}

function writeWav(pcm, rate = RATE) {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/** 60 ms frames of a clip, and the index of the last one that carries speech. */
function clipFrames(pcm) {
  const frames = [];
  let lastSpeech = -1;
  for (let i = 0; i < pcm.length; i += FRAME_SAMPLES) {
    const chunk = new Int16Array(FRAME_SAMPLES);
    chunk.set(pcm.subarray(i, i + FRAME_SAMPLES));
    let sum = 0;
    for (const v of chunk) sum += v * v;
    if (Math.sqrt(sum / chunk.length) >= SPEECH_RMS) lastSpeech = frames.length;
    frames.push(Buffer.from(chunk.buffer));
  }
  return { frames, lastSpeech };
}

const MP3_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
const MP3_KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

/** Play length of an MP3 (Layer III) in ms, from its frame headers; null if it is not one. */
function mp3DurationMs(buf) {
  let p = 0;
  if (buf.length > 10 && buf.toString('latin1', 0, 3) === 'ID3') p = 10 + ((buf[6] & 0x7f) << 21) + ((buf[7] & 0x7f) << 14) + ((buf[8] & 0x7f) << 7) + (buf[9] & 0x7f);
  let ms = 0;
  let frames = 0;
  while (p + 4 <= buf.length) {
    if (buf[p] !== 0xff || (buf[p + 1] & 0xe0) !== 0xe0) {
      if (frames) break;
      p++;
      continue;
    }
    const version = (buf[p + 1] >> 3) & 3;
    const layer = (buf[p + 1] >> 1) & 3;
    const kbps = (version === 3 ? MP3_KBPS_V1 : MP3_KBPS_V2)[buf[p + 2] >> 4];
    const rate = MP3_RATES[version] && MP3_RATES[version][(buf[p + 2] >> 2) & 3];
    if (version === 1 || layer !== 1 || !kbps || !rate) {
      if (frames) break;
      p++;
      continue;
    }
    const pad = (buf[p + 2] >> 1) & 1;
    const samples = version === 3 ? 1152 : 576;
    const len = Math.floor(((samples / 8) * kbps * 1000) / rate) + pad;
    ms += (samples / rate) * 1000;
    frames++;
    p += len;
  }
  return frames >= 2 ? Math.round(ms) : null;
}

/* ---------- the script and its clips ---------- */

function loadLines(file) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const langs = doc.languages || {};
  for (const [lang, block] of Object.entries(langs)) {
    for (const c of block.calls || []) {
      for (const line of [...(c.lines || []), ...(c.followUps || [])]) {
        if (!line.id || !line.text || !line.step) throw new Error(`${lang}/${c.name}: every line needs id, step and text`);
        if (!['rules', 'model'].includes(line.kind)) throw new Error(`${lang}/${c.name}/${line.id}: kind must be rules or model`);
      }
    }
  }
  return doc;
}

const clipPath = (clipsDir, lang, id) => path.join(clipsDir, lang, `${id}.wav`);

/** Sarvam text to speech for one caller line, as 16 kHz mono PCM16. Its key never leaves this process. */
async function makeClip(text, lang, voice) {
  const config = require('../server/config');
  if (!config.sarvamKey) throw new Error('a clip is missing and SARVAM_API_KEY is not set, so it cannot be made');
  const { getLanguage } = require('../server/phrases');
  const { voiceFor } = require('../server/speech');
  const v = voice || voiceFor(lang);
  const ask = async (body) => {
    const res = await fetch(`${config.sarvamBaseUrl}/text-to-speech`, {
      method: 'POST',
      headers: { 'api-subscription-key': config.sarvamKey, 'content-type': 'application/json' },
      body: JSON.stringify({ text, language_code: getLanguage(lang).locale, model: v.model, speaker: v.speaker, pace: 1.0, enable_preprocessing: true, ...body }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const err = new Error(`Sarvam text to speech answered ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const audio = Buffer.concat((data.audios || []).map((b) => Buffer.from(b, 'base64')));
    if (!audio.length) throw new Error('Sarvam returned no audio');
    return audio;
  };
  try {
    return readWav(await ask({ speech_sample_rate: 16000, output_audio_codec: 'wav' }));
  } catch (err) {
    if (err.status !== 400) throw err;
  }
  // That model would not give 16 kHz WAV: take its MP3 and convert it (macOS afconvert).
  const mp3 = await ask({ speech_sample_rate: 24000, output_audio_codec: 'mp3' });
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bench-clip-'));
  try {
    fs.writeFileSync(path.join(dir, 'in.mp3'), mp3);
    execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', path.join(dir, 'in.mp3'), path.join(dir, 'out.wav')]);
    return readWav(fs.readFileSync(path.join(dir, 'out.wav')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Every clip the chosen languages need, made once if missing. Returns { 'lang/id': pcm } and how many were made. */
async function ensureClips(doc, langs, clipsDir, { make = makeClip, log = console.log } = {}) {
  const clips = {};
  let made = 0;
  for (const lang of langs) {
    for (const c of doc.languages[lang].calls || []) {
      for (const line of [...(c.lines || []), ...(c.followUps || [])]) {
        const key = `${lang}/${line.id}`;
        if (clips[key]) continue;
        const file = clipPath(clipsDir, lang, line.id);
        if (!fs.existsSync(file)) {
          log(`making clip ${key} with Sarvam text to speech`);
          const pcm = await make(line.text, lang, doc.languages[lang].voice);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, writeWav(pcm));
          made++;
        }
        clips[key] = clipFrames(readWav(fs.readFileSync(file)));
        if (clips[key].lastSpeech < 0) throw new Error(`clip ${file} has no speech in it`);
      }
    }
  }
  return { clips, made };
}

/* ---------- HTTP ---------- */

async function httpJson(url, { method = 'GET', body, headers = {}, timeoutMs = 15_000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* not JSON */
  }
  return { status: res.status, json };
}

/** A caller session. Rate limited (429): wait and try again, twice. */
async function newSession(base, lang) {
  for (let attempt = 0; ; attempt++) {
    const { status, json } = await httpJson(`${base}/api/voice/sessions`, { method: 'POST', body: { lang } });
    if (status === 200 && json && json.token) return json;
    if (status === 429 && attempt < 2) {
      await sleep(30_000);
      continue;
    }
    throw new Error(`POST /api/voice/sessions answered ${status}${json && json.error ? ` (${json.error})` : ''}`);
  }
}

const wsUrlOf = (base, tok) => `${base.replace(/^http/, 'ws')}/v1/session?token=${encodeURIComponent(tok)}`;

/** What the server shows of its settings: /api/config, and /api/voice/timing with a passcode. */
async function serverSettings(base, pass) {
  const out = { config: null, timing: null };
  try {
    const c = await httpJson(`${base}/api/config`);
    out.config = c.status === 200 ? c.json : { unavailable: c.status };
  } catch (err) {
    out.config = { unavailable: err.message };
  }
  if (pass) {
    try {
      const t = await httpJson(`${base}/api/voice/timing`, { headers: { 'x-staff-pass': pass } });
      out.timing = t.status === 200 ? t.json : { unavailable: t.status };
    } catch (err) {
      out.timing = { unavailable: err.message };
    }
  }
  return out;
}

/* ---------- the local app ---------- */

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Start server/index.js on a spare port with an in-memory database. */
async function startLocalApp({ pass } = {}) {
  const port = await freePort();
  const passcode = pass || crypto.randomBytes(12).toString('hex');
  const logs = [];
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DATABASE_FILE: ':memory:', EVENT_MODE: 'true', LOG_TURNS: 'false', STAFF_PASSCODE: passcode },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const keep = (chunk) => {
    for (const line of String(chunk).split('\n')) if (line.trim()) logs.push(line);
    if (logs.length > 300) logs.splice(0, logs.length - 300);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  let exited = null;
  child.on('exit', (code, signal) => (exited = { code, signal }));
  const url = `http://127.0.0.1:${port}`;
  const started = Date.now();
  for (;;) {
    if (exited) throw new Error(`the app exited while starting (${exited.code ?? exited.signal}):\n${logs.slice(-20).join('\n')}`);
    try {
      const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() - started > 20_000) {
      child.kill('SIGKILL');
      throw new Error(`the app did not start in 20 s:\n${logs.slice(-20).join('\n')}`);
    }
    await sleep(150);
  }
  return {
    url,
    pass: passcode,
    logs,
    async stop() {
      if (exited) return;
      const done = new Promise((resolve) => child.on('exit', resolve));
      child.kill('SIGTERM');
      const t = setTimeout(() => child.kill('SIGKILL'), 5000);
      await done;
      clearTimeout(t);
    },
  };
}

/* ---------- one call ---------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

/**
 * Play one scripted call over the voice socket and time every caller turn.
 * opts: { base, lang, call: {name, lines, followUps}, clips, gapMs, playScale, replyTimeoutMs, log }
 * Returns { turns: [...], ended, lane, error }.
 */
async function runCall(opts) {
  const { base, lang, call: script, clips, gapMs = 600, playScale = 1, replyTimeoutMs = 45_000 } = opts;
  const session = await newSession(base, lang);
  const ws = new WebSocket(wsUrlOf(base, session.token));
  ws.binaryType = 'arraybuffer';

  const t0 = now();
  const at = () => Math.round((now() - t0) * 10) / 10; // ms since the call started, 0.1 ms
  const st = {
    lane: null,
    ended: null,
    closed: null,
    finals: [], // { t, text, turnSeq }
    processing: [], // t
    says: [], // { t, genId, promptId, lane, clauses }
    gens: new Map(), // genId -> { clauses: Map(clauseId -> {...}), firstChunkAt, firstEndAt, cleared }
    newestGen: 0,
    errors: [],
  };
  const waiters = [];
  const poke = () => {
    for (const w of [...waiters]) {
      if (w.test()) {
        waiters.splice(waiters.indexOf(w), 1);
        clearTimeout(w.timer);
        w.resolve(true);
      }
    }
  };
  const waitFor = (test, ms, what) =>
    new Promise((resolve, reject) => {
      if (test()) return resolve(true);
      const w = { test, resolve };
      w.timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(w), 1);
        reject(new Error(`timed out waiting for ${what}`));
      }, ms);
      waiters.push(w);
    });
  const send = (msg) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
  };

  const gen = (genId) => {
    if (!st.gens.has(genId)) st.gens.set(genId, { clauses: new Map(), firstChunkAt: null, firstEndAt: null, cleared: false, playing: 0 });
    return st.gens.get(genId);
  };

  /* Playback: clauses play one after another, each once its whole file has arrived. */
  let playEnd = 0;
  const timers = new Set();
  const later = (fn, ms) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, Math.max(0, ms));
    timers.add(t);
  };
  function play(genId, clauseId, durMs) {
    const g = gen(genId);
    const c = g.clauses.get(clauseId);
    const start = Math.max(now(), playEnd);
    playEnd = start + durMs;
    g.playing++;
    later(() => {
      if (g.cleared) return finishClause(g, c);
      send({ type: 'played', genId, clauseId, state: 'started', playedMs: 0 });
      later(() => {
        if (!g.cleared) send({ type: 'played', genId, clauseId, state: 'ended', playedMs: Math.round(durMs) });
        finishClause(g, c);
      }, durMs);
    }, start - now());
  }
  function finishClause(g, c) {
    c.played = true;
    g.playing--;
    poke();
  }

  /* The microphone: one 60 ms frame every 60 ms, silence unless a clip is queued. */
  const mic = { queue: [], seq: 0, startAt: 0, timer: null, sent: 0 };
  const silence = Buffer.alloc(FRAME_SAMPLES * 2);
  function pump() {
    if (ws.readyState !== 1) return;
    const item = mic.queue.shift();
    const pcm = item ? item.pcm : silence;
    const head = Buffer.alloc(8);
    head.writeUInt32LE(++mic.seq >>> 0, 0);
    head.writeUInt32LE(Math.round(now() - mic.startAt) >>> 0, 4);
    ws.send(Buffer.concat([head, pcm]));
    if (item && item.onSent) item.onSent(at());
    mic.sent++;
    const next = mic.startAt + mic.sent * FRAME_MS;
    mic.timer = setTimeout(pump, Math.max(0, next - now()));
  }

  ws.addEventListener('message', (e) => {
    const t = at();
    if (typeof e.data !== 'string') {
      const b = Buffer.from(e.data);
      if (b.length < 8) return;
      const g = gen(b.readUInt32LE(0));
      if (g.firstChunkAt == null) g.firstChunkAt = t;
      const c = g.clauses.get(b.readUInt16LE(4));
      if (c) c.bytes.push(b.subarray(8));
      return poke();
    }
    let m;
    try {
      m = JSON.parse(e.data);
    } catch {
      return;
    }
    switch (m.type) {
      case 'dev':
        DEV_LOG.push({ lang: st.lang || null, ...m });
        break;
      case 'lane':
        st.lane = { value: m.value, reason: m.reason, listen: m.listen, speak: m.speak };
        break;
      case 'final':
        st.finals.push({ t, text: m.text, turnSeq: m.turnSeq });
        break;
      case 'state':
        if (m.value === 'processing') st.processing.push(t);
        break;
      case 'say': {
        st.says.push({ t, genId: m.genId, promptId: m.promptId, lane: m.lane, clauses: (m.clauses || []).length });
        if (m.genId > st.newestGen) {
          for (const [id, g] of st.gens) if (id < m.genId) g.cleared = true;
          st.newestGen = m.genId;
        }
        const g = gen(m.genId);
        for (const cl of m.clauses || []) g.clauses.set(cl.clauseId, { text: cl.text, bytes: [], ended: false, played: false, durMs: null });
        // The device speaks it itself: report it played after a reading time.
        if (st.lane && st.lane.speak === 'client') {
          for (const cl of m.clauses || []) {
            const c = g.clauses.get(cl.clauseId);
            c.ended = true;
            c.durMs = estimateMs(cl.text) * playScale;
            play(m.genId, cl.clauseId, c.durMs);
          }
        }
        break;
      }
      case 'audio_start': {
        const c = gen(m.genId).clauses.get(m.clauseId);
        if (c) c.bytes = [];
        break;
      }
      case 'audio_end': {
        const g = gen(m.genId);
        const c = g.clauses.get(m.clauseId);
        if (!c || c.ended) break;
        c.ended = true;
        c.failed = Boolean(m.failed);
        if (g.firstEndAt == null && !c.failed) g.firstEndAt = t;
        if (g.cleared) {
          c.played = true;
          break;
        }
        const audio = Buffer.concat(c.bytes);
        c.audioBytes = audio.length;
        c.durMs = (c.failed ? 0 : mp3DurationMs(audio) ?? estimateMs(c.text)) * playScale;
        play(m.genId, m.clauseId, c.durMs);
        break;
      }
      case 'clear':
        for (const [id, g] of st.gens) if (id <= m.genId) g.cleared = true;
        break;
      case 'ended':
        st.ended = { reason: m.reason, caseRef: m.caseRef || null };
        break;
      case 'error':
        st.errors.push(m.code);
        break;
      default:
    }
    poke();
  });
  ws.addEventListener('close', (e) => {
    st.closed = { code: e.code, reason: e.reason };
    poke();
  });

  const result = { lang, call: script.name, turns: [], ended: null, lane: null, error: null };
  let ping = null;
  try {
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('the voice socket did not open')), { once: true });
    });
    // dev: the developer panel's lines (only if the server allows CARFIX_DEV_PANEL); kept in DEV_LOG.
    send({ type: 'hello', v: 1, client: 'web', in: 'pcm16/16000', out: ['audio/mpeg'], echoCancel: true, dev: true });
    await waitFor(() => st.lane || st.closed, 10_000, 'lane');
    if (!st.lane) throw new Error(`the socket closed before ready (${st.closed && st.closed.code})`);
    result.lane = st.lane;
    if (st.lane.listen !== 'server') throw new Error(`the server is not listening (lane ${st.lane.value}, ${st.lane.reason}), so turns cannot be timed`);
    mic.startAt = now();
    pump();
    ping = setInterval(() => send({ type: 'ping' }), 10_000);

    // The greeting.
    await waitFor(() => st.says.length || st.closed, replyTimeoutMs, 'the greeting');
    let reply = st.says[0];
    const used = new Set();
    let followUps = 0;

    for (;;) {
      if (!reply) break;
      // Wait until the reply has played to the end, as a polite caller does.
      const replyGen = reply.genId;
      await waitFor(() => st.closed || st.newestGen > replyGen || allPlayed(st.gens.get(replyGen)), 60_000, 'the reply to finish playing');
      if (st.ended || st.closed) break;
      // Several says can share a generation; take the newest one's step.
      const latest = st.says.filter((s) => s.genId === st.newestGen).at(-1) || reply;
      const step = stepOf(latest.promptId);
      let line = (script.lines || []).find((l) => !used.has(l) && l.step === step);
      if (!line && step === 'problem' && script.followUps && followUps < script.followUps.length) line = script.followUps[followUps++];
      if (!line) {
        if (result.turns.length < (script.lines || []).length) result.offScript = latest.promptId;
        break;
      }
      used.add(line);
      await sleep(gapMs);
      if (st.ended || st.closed) break;

      const clip = clips[`${lang}/${line.id}`];
      const turn = { line: line.id, kind: line.kind, step, text: line.text, startAt: at(), at: {} };
      const genBefore = st.newestGen;
      clip.frames.forEach((pcm, i) => mic.queue.push({ pcm, onSent: i === clip.lastSpeech ? (t) => (turn.at.stopped = t) : null }));

      try {
        await waitFor(() => st.closed || (turn.at.stopped != null && st.says.some((s) => s.genId > genBefore && s.t >= turn.startAt)), replyTimeoutMs + clip.frames.length * FRAME_MS, 'a reply');
        if (st.closed && !st.says.some((s) => s.genId > genBefore && s.t >= turn.startAt)) throw new Error('the call closed before a reply');
        const say = st.says.find((s) => s.genId > genBefore && s.t >= turn.startAt);
        const g = gen(say.genId);
        await waitFor(() => st.closed || g.firstChunkAt != null || [...g.clauses.values()].some((c) => c.ended), 30_000, 'the reply audio');
        // And the first whole clause (when a browser can decode it); a slow one only loses `playable`.
        await waitFor(() => st.closed || [...g.clauses.values()].some((c) => c.ended), 30_000, 'the first clause').catch(() => {});
        const finals = st.finals.filter((f) => f.t >= turn.startAt && f.t <= say.t);
        const handed = st.processing.find((t) => t >= turn.startAt && t <= say.t);
        Object.assign(turn.at, {
          lastFinal: finals.length ? finals.at(-1).t : null,
          firstFinal: finals.length ? finals[0].t : null,
          handed: handed != null ? handed : null,
          say: say.t,
          firstAudio: g.firstChunkAt,
          firstPlayable: g.firstEndAt,
        });
        turn.heard = finals.length ? finals.at(-1).text : '';
        turn.match = wordMatch(line.text, turn.heard);
        turn.reply = { promptId: say.promptId, lane: say.lane, clauses: say.clauses };
        turn.stages = stagesOf(turn.at);
        reply = say;
      } catch (err) {
        turn.error = err.message;
        turn.stages = stagesOf(turn.at);
        result.turns.push(turn);
        break;
      }
      result.turns.push(turn);
    }
    // Let the last words play before hanging up, as a caller would.
    if (!st.closed && !st.ended) send({ type: 'hangup' });
    await waitFor(() => st.closed, 15_000, 'the call to close').catch(() => {});
  } catch (err) {
    result.error = err.message;
  } finally {
    clearInterval(ping);
    clearTimeout(mic.timer);
    for (const t of timers) clearTimeout(t);
    if (ws.readyState === 0 || ws.readyState === 1) ws.close(1000);
  }
  result.ended = st.ended;
  if (st.errors.length) result.serverErrors = st.errors;
  return result;
}

/** The step a reply asks about: call.js's promptIds are v1.<step>; the greeting asks for the problem. */
const stepOf = (promptId) => {
  const step = String(promptId || '').replace(/^v1\./, '');
  return step === 'greet' ? 'problem' : step;
};
/** Reading time of a line with no audio to measure: about 65 ms a character. */
const estimateMs = (text) => Math.max(400, String(text || '').length * 65);
function allPlayed(g) {
  if (!g) return false;
  const list = [...g.clauses.values()];
  return list.length > 0 && list.every((c) => c.ended && c.played) && g.playing === 0;
}

/* ---------- tables ---------- */

const fmtMs = (v) => (v == null ? '-' : Math.round(v).toLocaleString('en-US'));
const pad = (s, n) => String(s).padStart(n);

/** Groups of turns by language and kind, each with the summary of every stage. */
function summarizeTurns(turns, target) {
  const groups = new Map();
  for (const t of turns) {
    const key = `${t.lang}/${t.kind}`;
    if (!groups.has(key)) groups.set(key, { lang: t.lang, kind: t.kind, turns: [] });
    groups.get(key).turns.push(t);
  }
  const out = [];
  for (const g of [...groups.values()].sort((a, b) => a.lang.localeCompare(b.lang) || a.kind.localeCompare(b.kind))) {
    const timed = g.turns.filter((t) => t.stages && t.stages.total != null);
    const stages = {};
    for (const s of [...STAGES, 'stt', 'hold', 'playable']) stages[s] = summarize(timed.map((t) => t.stages[s]));
    const matches = g.turns.filter((t) => typeof t.match === 'number').map((t) => t.match);
    out.push({
      lang: g.lang,
      kind: g.kind,
      turns: g.turns.length,
      failed: g.turns.length - timed.length,
      atTarget: timed.filter((t) => t.stages.total <= target).length,
      wordMatch: matches.length ? Math.round((matches.reduce((a, b) => a + b, 0) / matches.length) * 1000) / 1000 : null,
      stages,
      slowest: slowestStage(stages),
    });
  }
  return out;
}

function slowestStage(stages) {
  let best = null;
  for (const s of ['endpoint', 'think', 'voice']) if (stages[s].median != null && (!best || stages[s].median > stages[best].median)) best = s;
  return best;
}

const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '-');

function formatGroup(g, target) {
  const timed = g.turns - g.failed;
  const head =
    `${g.lang} · ${g.kind} · ${g.turns} turn${g.turns === 1 ? '' : 's'}` +
    (g.failed ? ` (${g.failed} without a reply)` : '') +
    ` · at or under ${fmtMs(target)} ms: ${g.atTarget} of ${timed} (${pct(g.atTarget, timed)})` +
    (g.wordMatch != null ? ` · words heard right: ${Math.round(g.wordMatch * 100)}%` : '');
  const rows = [`  ${'stage'.padEnd(10)}${pad('median', 8)}${pad('p95', 8)}${pad('best', 8)}${pad('worst', 8)}   (ms)`];
  for (const s of STAGES) {
    const x = g.stages[s];
    rows.push(`  ${(s === 'total' ? 'TOTAL' : s).padEnd(10)}${pad(fmtMs(x.median), 8)}${pad(fmtMs(x.p95), 8)}${pad(fmtMs(x.best), 8)}${pad(fmtMs(x.worst), 8)}`);
  }
  if (g.slowest) rows.push(`  slowest stage: ${g.slowest}`);
  return [head, ...rows].join('\n');
}

/** The stage that takes the most time over every timed turn. */
function overallSlowest(turns) {
  const timed = turns.filter((t) => t.stages && t.stages.total != null);
  if (!timed.length) return null;
  const sums = { endpoint: 0, think: 0, voice: 0 };
  for (const t of timed) for (const s of Object.keys(sums)) sums[s] += Math.max(0, t.stages[s] || 0);
  const total = timed.reduce((a, t) => a + t.stages.total, 0);
  const stage = Object.keys(sums).sort((a, b) => sums[b] - sums[a])[0];
  return { stage, share: total ? Math.round((sums[stage] / total) * 100) / 100 : null, median: median(timed.map((t) => t.stages[stage])) };
}

function formatReport(result) {
  const lines = [];
  for (const g of result.summary.groups) lines.push(formatGroup(g, result.target), '');
  const s = result.summary.slowest;
  if (s) lines.push(`Slowest stage: ${s.stage} (${Math.round(s.share * 100)}% of all waiting; median ${fmtMs(s.median)} ms a turn).`);
  return lines.join('\n');
}

/** Two result files side by side: the median and p95 of each stage, and the change. */
function formatCompare(a, b) {
  const label = (r) => `${r.label} (${String(r.startedAt || '').slice(0, 16).replace('T', ' ')})`;
  const out = [`A: ${label(a)}   ${a.url || ''}`, `B: ${label(b)}   ${b.url || ''}`, ''];
  const key = (g) => `${g.lang}/${g.kind}`;
  const bGroups = new Map(b.summary.groups.map((g) => [key(g), g]));
  const change = (x, y) => {
    if (x == null || y == null) return '-';
    const d = Math.round(y - x);
    const p = x ? ` (${d > 0 ? '+' : ''}${Math.round((d / x) * 100)}%)` : '';
    return `${d > 0 ? '+' : ''}${d.toLocaleString('en-US')}${p}`;
  };
  for (const ga of a.summary.groups) {
    const gb = bGroups.get(key(ga));
    if (!gb) {
      out.push(`${key(ga)}: only in A`, '');
      continue;
    }
    bGroups.delete(key(ga));
    const ta = ga.turns - ga.failed;
    const tb = gb.turns - gb.failed;
    out.push(`${ga.lang} · ${ga.kind} · at or under ${fmtMs(b.target)} ms: A ${pct(ga.atTarget, ta)} → B ${pct(gb.atTarget, tb)}`);
    out.push(`  ${'stage'.padEnd(10)}${pad('A median', 10)}${pad('B median', 10)}${pad('change', 16)}${pad('A p95', 9)}${pad('B p95', 9)}${pad('change', 16)}`);
    for (const s of STAGES) {
      const x = ga.stages[s];
      const y = gb.stages[s];
      out.push(
        `  ${(s === 'total' ? 'TOTAL' : s).padEnd(10)}${pad(fmtMs(x.median), 10)}${pad(fmtMs(y.median), 10)}${pad(change(x.median, y.median), 16)}` +
          `${pad(fmtMs(x.p95), 9)}${pad(fmtMs(y.p95), 9)}${pad(change(x.p95, y.p95), 16)}`,
      );
    }
    if (ga.wordMatch != null || gb.wordMatch != null) {
      const w = (v) => (v == null ? '-' : `${Math.round(v * 100)}%`);
      out.push(`  words heard right: A ${w(ga.wordMatch)} → B ${w(gb.wordMatch)}`);
    }
    out.push('');
  }
  for (const k of bGroups.keys()) out.push(`${k}: only in B`, '');
  return out.join('\n').trimEnd();
}

/* ---------- the run ---------- */

/**
 * The whole benchmark. opts as parseArgs gives, plus for tests: { linesFile, clipsDir, outDir,
 * playScale, replyTimeoutMs, makeClip, log, quiet }. Returns { result, file }.
 */
async function run(opts) {
  const log = opts.log || console.log;
  const doc = loadLines(opts.lines || path.join(BENCH, 'lines.json'));
  const all = Object.keys(doc.languages);
  const langs = opts.langs || all;
  const unknown = langs.filter((l) => !all.includes(l));
  if (unknown.length) throw new Error(`no lines for ${unknown.join(', ')} in the script (it has ${all.join(', ')})`);
  const clipsDir = opts.clips || path.join(BENCH, 'clips');
  const outDir = opts.out || path.join(BENCH, 'results');
  const { clips, made } = await ensureClips(doc, langs, clipsDir, { make: opts.makeClip, log });

  let app = null;
  let base = opts.url;
  let pass = opts.pass;
  if (!base) {
    log('starting the app on a spare port (in-memory database, EVENT_MODE)…');
    app = await startLocalApp({ pass });
    base = app.url;
    pass = app.pass;
  }
  const startedAt = new Date().toISOString();
  const calls = [];
  try {
    const before = await serverSettings(base, pass);
    for (let r = 1; r <= opts.runs; r++) {
      for (const lang of langs) {
        for (const c of doc.languages[lang].calls) {
          log(`call ${lang}/${c.name} (run ${r} of ${opts.runs})…`);
          const res = await runCall({ base, lang, call: c, clips, gapMs: opts.gap, playScale: opts.playScale, replyTimeoutMs: opts.replyTimeoutMs });
          res.run = r;
          calls.push(res);
          const timed = res.turns.filter((t) => t.stages && t.stages.total != null);
          log(
            `  ${timed.length} turn${timed.length === 1 ? '' : 's'} timed: ${timed.map((t) => `${t.line} ${fmtMs(t.stages.total)} ms`).join(', ') || 'none'}` +
              `${res.ended ? `; ended ${res.ended.reason}` : ''}${res.offScript ? `; off script at ${res.offScript}` : ''}${res.error ? `; ${res.error}` : ''}`,
          );
        }
      }
    }
    const after = await serverSettings(base, pass);
    const turns = calls.flatMap((c) => c.turns.map((t) => ({ ...t, lang: c.lang, call: c.call, run: c.run })));
    const result = {
      label: opts.label,
      startedAt,
      finishedAt: new Date().toISOString(),
      url: opts.url || 'local',
      target: opts.target,
      langs,
      runs: opts.runs,
      gapMs: opts.gap,
      node: process.version,
      speedSwitches: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^CARFIX_|^EVENT_MODE$|^SARVAM_(STT|TTS)_MODEL$/.test(k))),
      server: { config: after.config || before.config, timingBefore: before.timing, timing: after.timing },
      usage: {
        calls: calls.length,
        callerTurns: turns.length,
        modelTurns: turns.filter((t) => t.kind === 'model').length,
        replyClauses: turns.reduce((a, t) => a + ((t.reply && t.reply.clauses) || 0), 0),
        clipsMade: made,
      },
      summary: { groups: summarizeTurns(turns, opts.target), slowest: overallSlowest(turns) },
      calls: calls.map(({ turns: _t, ...rest }) => rest),
      turns,
    };
    fs.mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, `${opts.label}-${startedAt.replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
    return { result, file, logs: app ? app.logs : null };
  } finally {
    if (app) await app.stop();
  }
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`${err.message}\n\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  if (opts.compare) {
    const [a, b] = opts.compare.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
    console.log(formatCompare(a, b));
    return 0;
  }
  const { result, file } = await run(opts);
  console.log(`\n${formatReport(result)}\n\nSaved ${path.relative(process.cwd(), file)}`);
  return result.summary.groups.length ? 0 : 1;
}

if (require.main === module) {
  main().then(
    (code) => {
      if (DEV_LOG.length) {
        const out = require('node:path').join(__dirname, '..', 'bench', `dev-log-${Date.now()}.json`);
        require('node:fs').writeFileSync(out, JSON.stringify(DEV_LOG, null, 2));
        console.log(`developer panel lines: ${DEV_LOG.length}, saved ${out}`);
      }
      process.exit(code);
    },
    (err) => {
      console.error(`bench-voice: ${err.message}`);
      process.exit(1);
    },
  );
}

module.exports = {
  parseArgs,
  DEV_LOG,
  median,
  percentile,
  summarize,
  stagesOf,
  wordMatch,
  readWav,
  writeWav,
  clipFrames,
  mp3DurationMs,
  loadLines,
  ensureClips,
  summarizeTurns,
  overallSlowest,
  formatGroup,
  formatReport,
  formatCompare,
  runCall,
  run,
  main,
  STAGES,
};
