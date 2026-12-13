#!/usr/bin/env node
'use strict';

/**
 * One live check of the voice socket's ears chain (server/voice/ears-chain.js):
 * Google gemini-transcribe-live-1 first, Sarvam behind it.
 *
 *   node scripts/try-google-ears.js                  # en2, ta1, hi2 through the chain
 *   node scripts/try-google-ears.js --clips en1,kn1
 *   node scripts/try-google-ears.js --fallback       # also one clip with a broken Google key: Sarvam takes over
 *
 * Audio: the cached synthetic clips in bench/stt-audio/<id>.pcm (16 kHz mono PCM16; the
 * reference text is in <id>.txt), streamed in 100 ms frames at real-time pace with 1.5 s
 * of silence after. Prints the provider in use, ms from the end of speech to the final,
 * the final text and the reference. Keys come from .env and are never printed.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const config = require('../server/config');
const { createEarsChain } = require('../server/voice/ears-chain');
const google = require('../server/voice/ears-google');
const sarvam = require('../server/voice/ears-sarvam');
const { streamClip } = require('./bench-stt');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
};
const quiet = { info() {}, warn() {}, error() {} };

async function runClip(id, { brokenGoogle = false } = {}) {
  const pcm = fs.readFileSync(path.join(ROOT, 'bench', 'stt-audio', `${id}.pcm`));
  const ref = fs.readFileSync(path.join(ROOT, 'bench', 'stt-audio', `${id}.txt`), 'utf8').split('\n')[0];
  const lang = id.slice(0, 2) === 'qe' ? 'en' : id.slice(0, 2);
  const ev = { finals: [], providers: [], errors: [] };
  const createEars = createEarsChain(
    [
      { name: 'google', readyTimeoutMs: 3000, create: (o) => google.createEars({ ...o, ...(brokenGoogle ? { key: 'not-a-real-key' } : {}), log: quiet, logTurns: false }) },
      { name: 'sarvam', marksSarvamCredit: true, create: (o) => sarvam.createEars({ ...o, log: quiet, logTurns: false }) },
    ],
    { log: quiet, onProvider: (name, info) => ev.providers.push(`${name}${info.from ? ` (after ${info.from}: ${info.reason})` : ''}`) },
  );
  const ears = createEars({
    lang,
    onFinal: ({ text, lang: heard }) => text && ev.finals.push({ t: performance.now(), text, lang: heard }),
    onError: (err) => ev.errors.push(`${err.code}${err.fatal ? ' (fatal)' : ''}`),
  });
  if (!ears) return { id, error: 'no provider could start (keys?)' };
  const t0 = performance.now();
  await sleep(400); // the caller's first words usually come a moment after the call opens
  const s = await streamClip(pcm, (b) => ears.push(b));
  const deadline = performance.now() + 4000;
  while (performance.now() < deadline) {
    const last = ev.finals.at(-1);
    if (last && performance.now() - last.t > 700) break;
    await sleep(50);
  }
  const provider = ears.provider;
  ears.close();
  const last = ev.finals.at(-1);
  return {
    id,
    provider,
    providers: ev.providers.join(' -> '),
    finalMs: last ? Math.round(last.t - s.speechEndAt) : null,
    wallMs: Math.round(performance.now() - t0),
    text: ev.finals.map((f) => f.text).join(' '),
    heardLang: last ? last.lang : null,
    ref,
    errors: ev.errors,
  };
}

async function main() {
  if (!config.geminiKey) console.log('GEMINI_API_KEY is not set: Google will be skipped.');
  if (!config.sarvamKey) console.log('SARVAM_API_KEY is not set: no Sarvam fallback.');
  const clips = arg('clips', 'en2,ta1,hi2').split(',');
  const runs = clips.map((id) => [id, false]);
  if (process.argv.includes('--fallback')) runs.push([clips[0], true]);
  for (const [id, broken] of runs) {
    const r = await runClip(id, { brokenGoogle: broken });
    if (r.error) {
      console.log(`${id}: ${r.error}`);
      continue;
    }
    console.log(`${id}${broken ? ' [Google key broken on purpose]' : ''}`);
    console.log(`  provider   ${r.provider}   (${r.providers})`);
    console.log(`  final      ${r.finalMs ?? '–'} ms after the end of speech   heard ${r.heardLang}`);
    console.log(`  text       ${r.text || '(none)'}`);
    console.log(`  reference  ${r.ref}`);
    if (r.errors.length) console.log(`  errors     ${r.errors.join(', ')}`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
