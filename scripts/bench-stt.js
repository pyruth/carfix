#!/usr/bin/env node
'use strict';

/**
 * Streaming speech-to-text benchmark: Sarvam realtime vs Google Gemini Transcribe Live.
 *
 *   node scripts/bench-stt.js                       # every clip, every provider, once
 *   node scripts/bench-stt.js --providers sarvam    # sarvam | sarvamv3 | gemini | gemini35
 *   node scripts/bench-stt.js --clips en1,ta3       # a subset of the clips
 *
 * Keys come from .env (SARVAM_API_KEY, GEMINI_API_KEY). Nothing here prints them.
 *
 * The caller audio is SYNTHETIC: each line in LINES is spoken once by Sarvam text to
 * speech (server/speech.js, the voice per language), converted with ffmpeg to 16 kHz
 * mono PCM16 and kept in bench/stt-audio/<id>.pcm, so reruns cost nothing for audio.
 *
 * Each clip is streamed on a fresh connection per provider, in 100 ms chunks at
 * wall-clock pace, then 1.5 s of silence. Per clip:
 *   speechEnd    the moment the last chunk holding speech was sent (RMS over -40 dBFS)
 *   firstPartial first partial after the stream started, in ms after speechEnd (negative:
 *                it arrived while the caller was still talking)
 *   final        the last final transcript, in ms after speechEnd
 *   WER / CER    against the reference (lowercase, punctuation stripped, NFC); a clip can
 *                carry other accepted spellings (for example the native-script version of
 *                Tanglish) and the best one counts. The script of the reply is reported.
 * Results: a table per provider and language, medians, and bench/stt-<date>.json.
 *
 * Providers:
 *   sarvam    server/voice/ears-sarvam.js, wss://api.sarvam.ai/speech-to-text-realtime/ws,
 *             model saaras:v4, language_code=auto, keyterms from speech.js, 500 ms silence.
 *   gemini    gemini-transcribe-live-1 over the Live API (BidiGenerateContent, v1beta),
 *             responseModalities TEXT, inputAudioTranscription { languageCodes: [],
 *             customVocabulary }, automatic VAD with silenceDurationMs 500.
 *   gemini35  the same with gemini-3.5-transcribe-live (listed for the key; no doc page).
 *   sarvamv3  Sarvam saaras:v3-realtime (the other name the socket accepts; no keyterms).
 *
 * Model names Sarvam's socket accepts (checked 13 Dec 2026): 'saaras:v4' and
 * 'saaras:v3-realtime'. 'saaras:v4-realtime' is refused: error invalid_model, close 4000.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const AUDIO_DIR = path.join(ROOT, 'bench', 'stt-audio');
const RATE = 16000;
const BYTES_PER_MS = 32;
const CHUNK_MS = 100;
const TAIL_SILENCE_MS = 1500;
const SPEECH_RMS = 330; // about -40 dBFS
const GEMINI_WS = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

// Load .env before server/config.js is required (it does the same; this keeps the order obvious).
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

/* ---------- the caller lines ---------- */

// lang: the language Sarvam TTS speaks it in. ref: what was said. alt: other accepted spellings.
const LINES = [
  { id: 'en1', lang: 'en', ref: 'My brakes are squeaking when I stop the car' },
  { id: 'en2', lang: 'en', ref: 'I have a Maruti Swift 2017 and the AC is not cooling' },
  { id: 'en3', lang: 'en', ref: 'Can a mechanic come to Koramangala tomorrow morning' },
  { id: 'ta1', lang: 'ta', ref: 'என் கார் ஸ்டார்ட் ஆகல பேட்டரி பிரச்சனை மாதிரி இருக்கு' },
  { id: 'ta2', lang: 'ta', ref: 'பிரேக் போடும்போது ரொம்ப சத்தம் வருது' },
  {
    id: 'ta3',
    lang: 'ta',
    tanglish: true,
    ref: 'Side mirror udainju pochu Indiranagar la irukken',
    alt: ['சைட் மிரர் உடைஞ்சு போச்சு இந்திராநகர் ல இருக்கேன்', 'சைட் மிரர் உடைஞ்சு போச்சு இந்திராநகர்ல இருக்கேன்', 'சைட் மிரர் உடைஞ்சு போச்சு இந்திரா நகர்ல இருக்கேன்', 'Side mirror udainju pochu Indira nagar la irukken'],
  },
  { id: 'hi1', lang: 'hi', ref: 'गाड़ी गरम हो रही है इंजन से धुआं आ रहा है', alt: ['गाड़ी गर्म हो रही है इंजन से धुआं आ रहा है', 'गाड़ी गरम हो रही है इंजन से धुआँ आ रहा है'] },
  { id: 'hi2', lang: 'hi', ref: 'मेरी होंडा सिटी का क्लच बहुत टाइट है', alt: ['मेरी Honda City का clutch बहुत टाइट है', 'मेरी Honda City का clutch बहुत tight है'] },
  { id: 'kn1', lang: 'kn', ref: 'ನನ್ನ ಕಾರಿನ ಟೈರ್ ಪಂಕ್ಚರ್ ಆಗಿದೆ ಜಯನಗರಕ್ಕೆ ಬನ್ನಿ' },
  { id: 'te1', lang: 'te', ref: 'నా కారు బ్యాటరీ డౌన్ అయింది వైట్‌ఫీల్డ్ కి రండి', alt: ['నా కారు బ్యాటరీ డౌన్ అయింది వైట్ ఫీల్డ్ కి రండి', 'నా కారు బ్యాటరీ డౌన్ అయింది వైట్‌ఫీల్డ్‌కి రండి'] },
  // Quote requests, used by scripts/bench-gemini-live.js (not scored here unless named with --clips).
  { id: 'qen', lang: 'en', extra: true, ref: 'How much will it cost to replace the brake pads on my Maruti Swift' },
  { id: 'qta', lang: 'ta', extra: true, ref: 'என் ஹூண்டாய் ஐ20 க்கு பிரேக் பேட் மாத்த எவ்வளவு ஆகும்' },
  { id: 'qhi', lang: 'hi', extra: true, ref: 'मेरी स्विफ्ट की बैटरी बदलने में कितना खर्चा आएगा' },
];

/* ---------- audio ---------- */

/** The clip as 16 kHz mono PCM16, made once with Sarvam TTS and kept on disk. */
async function ensureClip(line) {
  const file = path.join(AUDIO_DIR, `${line.id}.pcm`);
  if (fs.existsSync(file)) return fs.readFileSync(file);
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  const { synthesize } = require('../server/speech');
  const { data } = await synthesize(line.ref, line.lang); // MP3, 24 kHz
  const mp3 = path.join(AUDIO_DIR, `${line.id}.mp3`);
  fs.writeFileSync(mp3, data);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', mp3, '-ac', '1', '-ar', String(RATE), '-f', 's16le', file]);
  fs.writeFileSync(path.join(AUDIO_DIR, `${line.id}.txt`), `${line.ref}\n(synthetic: Sarvam TTS, lang ${line.lang})\n`);
  return fs.readFileSync(file);
}

/** ms offset (from clip start) of the end of the last 100 ms chunk that holds speech. */
function speechEndMs(pcm) {
  const chunk = CHUNK_MS * BYTES_PER_MS;
  let last = 0;
  for (let off = 0; off < pcm.length; off += chunk) {
    const end = Math.min(pcm.length, off + chunk);
    let sum = 0;
    let n = 0;
    for (let i = off; i + 1 < end; i += 2) {
      const s = pcm.readInt16LE(i);
      sum += s * s;
      n += 1;
    }
    if (n && Math.sqrt(sum / n) > SPEECH_RMS) last = end;
  }
  return last / BYTES_PER_MS;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Send the clip then the silence in 100 ms chunks at wall-clock pace.
 * Returns { speechEndAt } (performance.now() when the last speech chunk was sent).
 */
async function streamClip(pcm, send, tailMs = TAIL_SILENCE_MS) {
  const chunk = CHUNK_MS * BYTES_PER_MS;
  const endOff = speechEndMs(pcm) * BYTES_PER_MS;
  const audio = Buffer.concat([pcm, Buffer.alloc(Math.round(tailMs * BYTES_PER_MS))]);
  const t0 = performance.now();
  let speechEndAt = null;
  for (let off = 0, i = 0; off < audio.length; off += chunk, i += 1) {
    const wait = t0 + i * CHUNK_MS - performance.now();
    if (wait > 0) await sleep(wait);
    send(audio.subarray(off, Math.min(audio.length, off + chunk)));
    if (speechEndAt === null && off + chunk >= endOff) speechEndAt = performance.now();
  }
  return { speechEndAt, startedAt: t0, audioMs: audio.length / BYTES_PER_MS };
}

/* ---------- scoring ---------- */

function normalize(text) {
  return String(text || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[​-‍]/g, '') // zero-width joiners (Telugu/Kannada spellings vary)
    .replace(/[\p{P}\p{S}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

function score(ref, hyp) {
  const r = normalize(ref);
  const h = normalize(hyp);
  const rw = r ? r.split(' ') : [];
  const hw = h ? h.split(' ') : [];
  const rc = [...r.replace(/ /g, '')];
  const hc = [...h.replace(/ /g, '')];
  return {
    wer: rw.length ? editDistance(rw, hw) / rw.length : null,
    cer: rc.length ? editDistance(rc, hc) / rc.length : null,
  };
}

/** The best score over the reference and its accepted alternatives. */
function bestScore(line, hyp) {
  const refs = [line.ref, ...(line.alt || [])];
  let best = null;
  for (const ref of refs) {
    const s = { ...score(ref, hyp), ref };
    if (!best || s.wer < best.wer || (s.wer === best.wer && s.cer < best.cer)) best = s;
  }
  return best;
}

const SCRIPTS = [
  ['latin', /[a-z]/i],
  ['tamil', /[஀-௿]/],
  ['devanagari', /[ऀ-ॿ]/],
  ['kannada', /[ಀ-೿]/],
  ['telugu', /[ఀ-౿]/],
];

/** The scripts in a text, the main one first, e.g. "tamil+latin". */
function scriptOf(text) {
  const counts = SCRIPTS.map(([name, re]) => [name, [...String(text || '')].filter((c) => re.test(c)).length]).filter(([, n]) => n > 0);
  counts.sort((a, b) => b[1] - a[1]);
  return counts.map(([n]) => n).join('+') || 'none';
}

const EXPECTED_SCRIPT = { en: 'latin', ta: 'tamil', hi: 'devanagari', kn: 'kannada', te: 'telugu' };

function median(xs) {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/* ---------- providers ---------- */

/** One clip through Sarvam's realtime socket (server/voice/ears-sarvam.js). */
async function runSarvam(pcm, opts = {}) {
  const { createEars } = require('../server/voice/ears-sarvam');
  const ev = { partials: [], finals: [], errors: [], vadEnd: null };
  const quietLog = { info() {}, warn: (m) => ev.errors.push(String(m)), error: (m) => ev.errors.push(String(m)) };
  const ears = createEars({
    model: opts.model || 'saaras:v4',
    logTurns: false,
    log: quietLog,
    onPartial: ({ text, lang }) => ev.partials.push({ t: performance.now(), text, lang }),
    onFinal: ({ text, lang }) => ev.finals.push({ t: performance.now(), text, lang }),
    onSpeechEnd: () => {
      ev.vadEnd = performance.now();
    },
    onError: (err) => ev.errors.push(`${err.code || 'error'}${err.fatal ? ' (fatal)' : ''}: ${err.message}`),
  });
  if (!ears) return { error: 'no Sarvam key' };
  await sleep(600); // let the socket open; ears buffers up to 1 s while opening anyway
  const s = await streamClip(pcm, (b) => ears.push(b));
  // Wait for a non-empty final, then a quiet 700 ms; at most 4 s.
  const deadline = performance.now() + 4000;
  while (performance.now() < deadline) {
    const last = ev.finals.filter((f) => f.text).at(-1);
    if (last && performance.now() - Math.max(last.t, ev.partials.at(-1)?.t || 0) > 700) break;
    await sleep(50);
  }
  ears.close();
  const finals = ev.finals.filter((f) => f.text);
  return {
    text: finals.map((f) => f.text).join(' '),
    detectedLang: finals.at(-1)?.lang || null,
    firstPartialMs: ev.partials.length ? Math.round(ev.partials[0].t - s.speechEndAt) : null,
    finalMs: finals.length ? Math.round(finals.at(-1).t - s.speechEndAt) : null,
    vadEndMs: ev.vadEnd ? Math.round(ev.vadEnd - s.speechEndAt) : null,
    partials: ev.partials.length,
    finalsCount: finals.length,
    errors: ev.errors,
  };
}

/** Open a Gemini Live socket and wait for setupComplete. Resolves { ws, events } or rejects with the close reason. */
function openGemini(setup, onMessage) {
  const WebSocket = require('ws');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(GEMINI_WS, { headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY }, perMessageDeflate: false });
    let ready = false;
    const timer = setTimeout(() => {
      if (!ready) {
        ws.terminate();
        reject(new Error('no setupComplete within 10 s'));
      }
    }, 10000);
    ws.on('open', () => ws.send(JSON.stringify({ setup })));
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (msg.setupComplete && !ready) {
        ready = true;
        clearTimeout(timer);
        resolve(ws);
        return;
      }
      onMessage(msg, performance.now());
    });
    ws.on('unexpected-response', (req, res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        clearTimeout(timer);
        reject(new Error(`HTTP ${res.statusCode}: ${body.replace(/key=[^&\s"]+/g, 'key=…').slice(0, 300)}`));
      });
    });
    ws.on('close', (code, reason) => {
      clearTimeout(timer);
      ws.closeInfo = `${code} ${String(reason || '').slice(0, 300)}`;
      if (!ready) reject(new Error(`closed before setupComplete: ${ws.closeInfo}`));
    });
    ws.on('error', () => {}); // the close carries the reason
  });
}

/** Car models and Bengaluru areas, the same list Sarvam gets. */
function vocabulary() {
  try {
    return require('../server/speech').KEYTERMS;
  } catch {
    return [];
  }
}

/** One clip through Gemini Transcribe Live. */
async function runGemini(pcm, model, state) {
  const ev = { partials: [], finals: [], other: [] };
  const base = {
    model: `models/${model}`,
    generationConfig: { responseModalities: ['TEXT'] },
    inputAudioTranscription: { languageCodes: [], customVocabulary: vocabulary() },
    realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 500 } },
  };
  // Fall back if a field is refused (recorded once per model in state.fallbacks).
  const variants = [
    ['full', base],
    ['no-silenceDurationMs', { ...base, realtimeInputConfig: undefined }],
    ['no-customVocabulary', { ...base, realtimeInputConfig: undefined, inputAudioTranscription: { languageCodes: [] } }],
  ];
  const onMessage = (msg, t) => {
    const sc = msg.serverContent;
    if (sc?.interimInputTranscription?.text) ev.partials.push({ t, text: sc.interimInputTranscription.text });
    if (sc?.inputTranscription) ev.finals.push({ t, text: sc.inputTranscription.text || '', lang: sc.inputTranscription.languageCode || null });
    if (msg.goAway || msg.error) ev.other.push(JSON.stringify(msg).slice(0, 200));
  };
  let ws = null;
  let used = null;
  const refused = [];
  for (const [name, setup] of variants) {
    if (state.variant && name !== state.variant) continue;
    try {
      ws = await openGemini(setup, onMessage);
      used = name;
      break;
    } catch (err) {
      refused.push(`${name}: ${err.message}`);
      if (state.variant) break;
    }
  }
  if (!ws) return { error: refused.join(' | ') };
  state.variant = used;
  if (refused.length) state.refused = refused;
  const send = (b) => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ realtimeInput: { audio: { data: b.toString('base64'), mimeType: `audio/pcm;rate=${RATE}` } } }));
  };
  const s = await streamClip(pcm, send);
  let forced = false;
  let deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    const last = ev.finals.filter((f) => f.text).at(-1);
    if (last && performance.now() - last.t > 700) break;
    if (!forced && performance.now() > deadline - 1500 && !last) {
      forced = true; // no final yet: tell the server the stream ended (hybrid VAD style)
      if (ws.readyState === 1) ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      deadline += 2000;
    }
    await sleep(50);
  }
  try {
    ws.close(1000);
  } catch {
    /* gone */
  }
  const finals = ev.finals.filter((f) => f.text);
  return {
    text: finals.map((f) => f.text.trim()).join(' ').trim(),
    detectedLang: finals.at(-1)?.lang || null,
    firstPartialMs: ev.partials.length ? Math.round(ev.partials[0].t - s.speechEndAt) : null,
    finalMs: finals.length ? Math.round(finals.at(-1).t - s.speechEndAt) : null,
    partials: ev.partials.length,
    finalsCount: finals.length,
    forcedStreamEnd: forced,
    closeInfo: ws.closeInfo || null,
    errors: ev.other,
  };
}

const PROVIDERS = {
  sarvam: { label: 'Sarvam saaras:v4 (realtime ws)', run: (pcm) => runSarvam(pcm) },
  sarvamv3: { label: 'Sarvam saaras:v3-realtime (realtime ws)', run: (pcm) => runSarvam(pcm, { model: 'saaras:v3-realtime' }) },
  gemini: { label: 'Google gemini-transcribe-live-1', model: 'gemini-transcribe-live-1' },
  gemini35: { label: 'Google gemini-3.5-transcribe-live', model: 'gemini-3.5-transcribe-live' },
};

/* ---------- main ---------- */

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const pad = (v, n) => String(v ?? '–').padEnd(n);
const fmtMs = (v) => (v === null || v === undefined ? '–' : `${v}`);
const fmtPct = (v) => (v === null || v === undefined ? '–' : `${Math.round(v * 100)}%`);

async function main() {
  const providerIds = arg('providers', 'sarvam,sarvamv3,gemini,gemini35').split(',').filter((p) => PROVIDERS[p]);
  const clipIds = arg('clips', null)?.split(',');
  const lines = LINES.filter((l) => (clipIds ? clipIds.includes(l.id) : !l.extra));

  console.log('Audio is SYNTHETIC (Sarvam TTS), cached in bench/stt-audio/. 100 ms chunks, real-time pace, then 1.5 s silence.\n');
  const clips = {};
  for (const line of lines) {
    clips[line.id] = await ensureClip(line);
  }
  const totalAudioMs = lines.reduce((s, l) => s + clips[l.id].length / BYTES_PER_MS + TAIL_SILENCE_MS, 0);
  console.log(`${lines.length} clips, ${(totalAudioMs / 1000).toFixed(1)} s streamed per provider.\n`);

  const results = [];
  const providerInfo = {};
  for (const pid of providerIds) {
    const p = PROVIDERS[pid];
    const state = {};
    providerInfo[pid] = { label: p.label, model: p.model || (pid === 'sarvamv3' ? 'saaras:v3-realtime' : 'saaras:v4') };
    for (const line of lines) {
      const pcm = clips[line.id];
      let r;
      try {
        r = p.model ? await runGemini(pcm, p.model, state) : await p.run(pcm);
      } catch (err) {
        r = { error: err.message };
      }
      if (r.error && p.model && !state.variant) {
        // The model itself is refused: record and skip its other clips.
        providerInfo[pid].error = r.error;
        console.log(`${pid}: ${r.error}`);
        break;
      }
      const sc = r.text !== undefined ? bestScore(line, r.text) : { wer: null, cer: null };
      const script = scriptOf(r.text);
      const row = {
        provider: pid,
        clip: line.id,
        lang: line.lang,
        tanglish: Boolean(line.tanglish),
        ref: line.ref,
        hyp: r.text ?? null,
        scoredAgainst: sc.ref || null,
        wer: sc.wer,
        cer: sc.cer,
        script,
        expectedScript: line.tanglish ? 'latin (or tamil)' : EXPECTED_SCRIPT[line.lang],
        scriptMismatch: line.tanglish ? !/latin|tamil/.test(script.split('+')[0]) : script.split('+')[0] !== EXPECTED_SCRIPT[line.lang],
        ...r,
      };
      delete row.text;
      results.push(row);
      console.log(
        `${pad(pid, 9)}${pad(line.id, 5)} partial ${pad(fmtMs(r.firstPartialMs), 6)} final ${pad(fmtMs(r.finalMs), 6)} WER ${pad(fmtPct(sc.wer), 5)} CER ${pad(fmtPct(sc.cer), 5)} [${script}] ${r.error ? `ERROR ${r.error}` : r.text}`,
      );
    }
    providerInfo[pid].setupVariant = state.variant || null;
    if (state.refused) providerInfo[pid].refusedVariants = state.refused;
    console.log('');
  }

  // Summary: medians per provider per language (+ tanglish separately).
  const groups = [];
  for (const pid of providerIds) {
    const rows = results.filter((r) => r.provider === pid);
    const keys = [...new Set(rows.map((r) => (r.tanglish ? 'ta-Latn' : r.lang)))];
    for (const k of [...keys, 'ALL']) {
      const g = rows.filter((r) => k === 'ALL' || (r.tanglish ? 'ta-Latn' : r.lang) === k);
      groups.push({
        provider: pid,
        lang: k,
        n: g.length,
        firstPartialMs: median(g.map((r) => r.firstPartialMs)),
        finalMs: median(g.map((r) => r.finalMs)),
        wer: median(g.map((r) => r.wer)),
        cer: median(g.map((r) => r.cer)),
        noFinal: g.filter((r) => r.finalMs === null).length,
        scriptMismatch: g.filter((r) => r.scriptMismatch).length,
      });
    }
  }
  console.log('Medians (ms after the end of speech; WER/CER on normalized text)');
  console.log(`${pad('provider', 10)}${pad('lang', 9)}${pad('n', 3)}${pad('1st partial', 12)}${pad('final', 7)}${pad('WER', 6)}${pad('CER', 6)}${pad('no final', 9)}script≠`);
  for (const g of groups) {
    console.log(`${pad(g.provider, 10)}${pad(g.lang, 9)}${pad(g.n, 3)}${pad(fmtMs(g.firstPartialMs), 12)}${pad(fmtMs(g.finalMs), 7)}${pad(fmtPct(g.wer), 6)}${pad(fmtPct(g.cer), 6)}${pad(g.noFinal, 9)}${g.scriptMismatch}`);
  }

  const date = new Date().toISOString().slice(0, 10);
  const out = path.join(ROOT, 'bench', `stt-${date}.json`);
  fs.writeFileSync(
    out,
    JSON.stringify(
      {
        date: new Date().toISOString(),
        note: 'Synthetic caller audio (Sarvam TTS bulbul voices from server/speech.js), 16 kHz mono PCM16, 100 ms chunks at real-time pace + 1.5 s silence. Latencies in ms after the last speech chunk was sent; negative firstPartial = arrived during speech.',
        providers: providerInfo,
        totalAudioSecondsPerProvider: totalAudioMs / 1000,
        summary: groups,
        clips: results,
      },
      null,
      2,
    ),
  );
  console.log(`\nSaved ${path.relative(ROOT, out)}`);
}

module.exports = { LINES, ensureClip, speechEndMs, streamClip, scriptOf, normalize, score, median, openGemini, GEMINI_WS, RATE, BYTES_PER_MS, CHUNK_MS };

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
