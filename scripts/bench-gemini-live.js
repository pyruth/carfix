#!/usr/bin/env node
'use strict';

/**
 * Gemini Live speech-to-speech benchmark: a car-repair agent with one tool.
 *
 *   node scripts/bench-gemini-live.js                                  # every model below, 6 clips
 *   node scripts/bench-gemini-live.js --models gemini-4-live --clips qen,qta
 *   node scripts/bench-gemini-live.js --voice Kore                     # a prebuilt voice name
 *
 * Key: GEMINI_API_KEY from .env (never printed). Caller audio: the SYNTHETIC clips of
 * scripts/bench-stt.js (Sarvam TTS, cached in bench/stt-audio/, made on first use).
 *
 * Protocol (ai.google.dev/gemini-api/docs/live-api/{capabilities,tools}, api-reference/live, 13 Dec 2026):
 *   wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent
 *   header x-goog-api-key
 *   UP   {setup:{model:'models/<id>', generationConfig:{responseModalities:['AUDIO'], speechConfig?},
 *               systemInstruction:{parts:[{text}]}, tools:[{functionDeclarations:[get_quote]}],
 *               inputAudioTranscription:{}, outputAudioTranscription:{},
 *               realtimeInputConfig:{automaticActivityDetection:{silenceDurationMs:500}}}}
 *        {realtimeInput:{audio:{data:<b64 PCM16 16 kHz>, mimeType:'audio/pcm;rate=16000'}}}
 *        {toolResponse:{functionResponses:[{id, name, response:{result}}]}}
 *   DOWN {setupComplete:{}}  {serverContent:{modelTurn:{parts:[{inlineData:{data,mimeType}}]},
 *         inputTranscription, outputTranscription, generationComplete, turnComplete, interrupted}}
 *        {toolCall:{functionCalls:[{id,name,args}]}}  {goAway}  {usageMetadata}
 *   Output audio is 24 kHz PCM16. gemini-4-live and gemini-3.8-live default to NON_BLOCKING
 *   (async) tools; this script asks for BLOCKING there so "time to the priced reply" is
 *   one number. gemini-3.1-flash-live-preview is synchronous only (behavior omitted).
 *
 * Per clip, on a fresh session: the clip at real-time pace in 100 ms chunks, then
 * silence (still streamed, like an open mic) until turnComplete or 15 s.
 *   firstAudio   ms from the end of the caller's speech to the first reply audio byte
 *   toolCall     ms from the end of speech to the toolCall message (if any)
 *   toolRoundTrip ms from sending the toolResponse to the next reply audio byte
 * The reply's transcript (outputAudioTranscription) and the input transcript are kept.
 * Reply audio is saved to bench/gemini-live-audio/<model>-<clip>.wav for listening.
 * Results: a table and bench/gemini-live-<date>.json.
 */

const fs = require('node:fs');
const path = require('node:path');
const stt = require('./bench-stt');

const ROOT = path.join(__dirname, '..');
const OUT_AUDIO = path.join(ROOT, 'bench', 'gemini-live-audio');
const MODELS = ['gemini-3.8-live', 'gemini-4-live', 'gemini-3.1-flash-live-preview'];
const CLIPS = ['qen', 'qta', 'qhi', 'en1', 'ta3', 'kn1']; // q* ask for a price: the tool is expected
const TURN_TIMEOUT_MS = 15000;
const QUOTE = 'Rs 2,400 including parts and labour, about 1 hour at your doorstep';

const SYSTEM = [
  'You are the phone agent of CarFix, a doorstep car-repair service in Bengaluru.',
  "Reply briefly (one or two short sentences) in the caller's own language; if they mix Tamil and English, you may mix too.",
  'Never state a price unless it came from the get_quote tool. When the caller asks what a job costs and you know the job and car, call get_quote.',
  'If the job or the car is missing, ask for it.',
].join(' ');

const GET_QUOTE = {
  name: 'get_quote',
  description: 'The fixed CarFix price for a repair job on a car model. Call it before saying any price.',
  parameters: {
    type: 'OBJECT',
    properties: {
      job: { type: 'STRING', description: 'The repair job, e.g. "brake pad replacement"' },
      car: { type: 'STRING', description: 'The car make and model, e.g. "Maruti Swift"' },
    },
    required: ['job', 'car'],
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function setupFor(model, voice) {
  const blocking = model !== 'gemini-3.1-flash-live-preview';
  const setup = {
    model: `models/${model}`,
    generationConfig: { responseModalities: ['AUDIO'] },
    systemInstruction: { parts: [{ text: SYSTEM }] },
    tools: [{ functionDeclarations: [blocking ? { ...GET_QUOTE, behavior: 'BLOCKING' } : GET_QUOTE] }],
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 500 } },
  };
  if (voice) setup.generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } };
  return setup;
}

function wav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** One caller turn on a fresh session. */
async function runClip(model, line, pcm, voice) {
  const ev = { audio: [], firstAudio: null, toolCalls: [], toolSentAt: null, audioAfterTool: null, out: [], inp: [], turnComplete: null, interrupted: false, other: [] };
  let ws;
  const onMessage = (msg, t) => {
    if (msg.toolCall) {
      for (const fc of msg.toolCall.functionCalls || []) {
        ev.toolCalls.push({ t, name: fc.name, args: fc.args });
        const reply = { toolResponse: { functionResponses: [{ id: fc.id, name: fc.name, response: { result: fc.name === 'get_quote' ? QUOTE : 'unknown tool' } }] } };
        ws.send(JSON.stringify(reply));
        ev.toolSentAt = performance.now();
      }
    }
    const sc = msg.serverContent;
    if (sc) {
      for (const part of sc.modelTurn?.parts || []) {
        if (part.inlineData?.data) {
          if (ev.firstAudio === null) ev.firstAudio = t;
          if (ev.toolSentAt !== null && ev.audioAfterTool === null) ev.audioAfterTool = t;
          ev.audio.push(Buffer.from(part.inlineData.data, 'base64'));
        }
      }
      if (sc.outputTranscription?.text) ev.out.push(sc.outputTranscription.text);
      if (sc.inputTranscription?.text) ev.inp.push({ text: sc.inputTranscription.text, lang: sc.inputTranscription.languageCode || null });
      if (sc.interrupted) ev.interrupted = true;
      if (sc.turnComplete && (ev.firstAudio !== null || ev.toolCalls.length)) ev.turnComplete = t;
    }
    if (msg.goAway) ev.other.push(`goAway ${JSON.stringify(msg.goAway).slice(0, 120)}`);
  };
  try {
    ws = await stt.openGemini(setupFor(model, voice), onMessage);
  } catch (err) {
    return { error: err.message };
  }
  const send = (b) => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ realtimeInput: { audio: { data: b.toString('base64'), mimeType: `audio/pcm;rate=${stt.RATE}` } } }));
  };
  const s = await stt.streamClip(pcm, send, 500);
  // Keep the "mic" open with silence until the reply is done.
  const silence = Buffer.alloc(stt.CHUNK_MS * stt.BYTES_PER_MS);
  const end = performance.now() + TURN_TIMEOUT_MS;
  while (performance.now() < end && ev.turnComplete === null && ws.readyState === 1) {
    send(silence);
    await sleep(stt.CHUNK_MS);
  }
  const closeInfo = ws.closeInfo || null;
  try {
    ws.close(1000);
  } catch {
    /* gone */
  }
  const audio = Buffer.concat(ev.audio);
  let audioFile = null;
  if (audio.length) {
    fs.mkdirSync(OUT_AUDIO, { recursive: true });
    audioFile = path.join(OUT_AUDIO, `${model}-${line.id}.wav`);
    fs.writeFileSync(audioFile, wav(audio, 24000));
  }
  const since = (t) => (t === null || t === undefined ? null : Math.round(t - s.speechEndAt));
  const reply = ev.out.join('').replace(/\s+/g, ' ').trim();
  return {
    firstAudioMs: since(ev.firstAudio),
    toolCalled: ev.toolCalls.length > 0,
    toolCalls: ev.toolCalls.map((c) => ({ name: c.name, args: c.args, atMs: since(c.t) })),
    toolRoundTripMs: ev.toolSentAt !== null && ev.audioAfterTool !== null ? Math.round(ev.audioAfterTool - ev.toolSentAt) : null,
    turnCompleteMs: since(ev.turnComplete),
    replyTranscript: reply,
    replyScript: stt.scriptOf(reply),
    replyAudioSeconds: +(audio.length / 48000).toFixed(2),
    heard: ev.inp.map((i) => i.text).join('').trim(),
    heardLang: ev.inp.at(-1)?.lang || null,
    mentionsPrice: /\d|₹|rs\.?|rupee|ரூ|रुपय|ರೂ/i.test(reply),
    interrupted: ev.interrupted,
    timedOut: ev.turnComplete === null,
    closeInfo,
    audioFile: audioFile ? path.relative(ROOT, audioFile) : null,
    notes: ev.other,
  };
}

async function listVoices() {
  try {
    const voices = [];
    let token = '';
    for (let page = 0; page < 10; page += 1) {
      const url = `https://generativelanguage.googleapis.com/v1beta/voices?type=prebuilt&pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`;
      const res = await fetch(url, { headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY } });
      if (!res.ok) return { error: `HTTP ${res.status}` };
      const j = await res.json();
      voices.push(...(j.voices || []));
      token = j.nextPageToken || j.next_page_token; // the API answers in snake_case
      if (!token) break;
    }
    const byLang = {};
    for (const v of voices) byLang[v.language_code || '?'] = (byLang[v.language_code || '?'] || 0) + 1;
    const ours = ['en-IN', 'hi-IN', 'ta-IN', 'kn-IN', 'te-IN'];
    const forUs = Object.fromEntries(ours.map((l) => [l, voices.filter((v) => v.language_code === l).map((v) => `${v.id} (${v.gender || '?'})`)]));
    return { count: voices.length, byLanguage: byLang, indianLanguages: Object.fromEntries(ours.map((l) => [l, byLang[l] || 0])), forUs };
  } catch (err) {
    return { error: err.message };
  }
}

const pad = (v, n) => String(v ?? '–').padEnd(n);

async function main() {
  const models = arg('models', MODELS.join(',')).split(',');
  const clipIds = arg('clips', CLIPS.join(',')).split(',');
  const voice = arg('voice', null);
  const lines = clipIds.map((id) => stt.LINES.find((l) => l.id === id)).filter(Boolean);

  console.log('Caller audio is SYNTHETIC (Sarvam TTS), from bench/stt-audio/.\n');
  const clips = {};
  for (const l of lines) clips[l.id] = await stt.ensureClip(l);

  const modelStatus = {};
  const rows = [];
  for (const model of models) {
    console.log(`== ${model}`);
    for (const line of lines) {
      const r = await runClip(model, line, clips[line.id], voice);
      if (r.error) {
        modelStatus[model] = { works: false, error: r.error };
        console.log(`   refused: ${r.error}`);
        break; // the model or the key is refused: do not retry
      }
      modelStatus[model] = { works: true };
      const expectTool = line.id.startsWith('q');
      rows.push({ model, clip: line.id, lang: line.tanglish ? 'ta-Latn' : line.lang, said: line.ref, expectTool, ...r });
      console.log(
        `   ${pad(line.id, 5)} firstAudio ${pad(r.firstAudioMs, 6)} tool ${pad(r.toolCalled ? `yes@${r.toolCalls[0].atMs}` : expectTool ? 'NO' : 'no', 10)} toolRT ${pad(r.toolRoundTripMs, 6)} [${r.replyScript}] ${r.replyTranscript}`,
      );
    }
  }

  const summary = [];
  for (const model of models.filter((m) => modelStatus[m]?.works)) {
    const mr = rows.filter((r) => r.model === model);
    for (const lang of [...new Set(mr.map((r) => r.lang)), 'ALL']) {
      const g = mr.filter((r) => lang === 'ALL' || r.lang === lang);
      summary.push({
        model,
        lang,
        n: g.length,
        firstAudioMs: stt.median(g.map((r) => r.firstAudioMs)),
        toolRoundTripMs: stt.median(g.map((r) => r.toolRoundTripMs)),
        toolWhenExpected: `${g.filter((r) => r.expectTool && r.toolCalled).length}/${g.filter((r) => r.expectTool).length}`,
        priceWithoutTool: g.filter((r) => r.mentionsPrice && !r.toolCalled).length,
      });
    }
  }
  if (summary.length) {
    console.log('\nMedians (ms after the end of caller speech)');
    console.log(`${pad('model', 31)}${pad('lang', 9)}${pad('n', 3)}${pad('firstAudio', 11)}${pad('toolRT', 8)}${pad('tool/expected', 14)}price w/o tool`);
    for (const g of summary) console.log(`${pad(g.model, 31)}${pad(g.lang, 9)}${pad(g.n, 3)}${pad(g.firstAudioMs, 11)}${pad(g.toolRoundTripMs, 8)}${pad(g.toolWhenExpected, 14)}${g.priceWithoutTool}`);
  }

  const voices = await listVoices();
  console.log(`\nVoices (GET /v1beta/voices?type=prebuilt): ${voices.error || `${voices.count} prebuilt; ${JSON.stringify(voices.indianLanguages)}`}`);

  const date = new Date().toISOString().slice(0, 10);
  const out = path.join(ROOT, 'bench', `gemini-live-${date}.json`);
  fs.writeFileSync(
    out,
    JSON.stringify({ date: new Date().toISOString(), note: 'Synthetic caller audio (Sarvam TTS). One fresh session per clip. Times in ms after the last caller speech chunk was sent.', systemInstruction: SYSTEM, toolResult: QUOTE, voice, models: modelStatus, summary, clips: rows, voices }, null, 2),
  );
  console.log(`Saved ${path.relative(ROOT, out)}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
