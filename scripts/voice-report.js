#!/usr/bin/env node
'use strict';

/**
 * A report on live test calls recorded with VOICE_TEST_LOG=1 (server/voice/recorder.js).
 *
 *   node scripts/voice-report.js                 today's calls
 *   node scripts/voice-report.js 2026-12-13      one day
 *   node scripts/voice-report.js --last 3        the last three calls of the newest day
 *   node scripts/voice-report.js --since 14:30   calls started at or after 14:30 (local time)
 *
 * Writes markdown to stdout: a summary across the calls (waits, silences, fillers,
 * interruptions, ignored echo, outcomes), then each call as a timeline.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'logs', 'voice-tests');
const SILENT_MS = 1500; // the caller waited this long with nothing playing: worth a look

function args(argv) {
  const o = { day: null, last: null, since: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--last') o.last = Number(argv[++i]);
    else if (argv[i] === '--since') o.since = argv[++i];
    else if (/^\d{4}-\d{2}-\d{2}$/.test(argv[i])) o.day = argv[i];
  }
  return o;
}

function readCall(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const rows = [];
  for (const l of lines) {
    try {
      rows.push(JSON.parse(l));
    } catch {
      /* a half-written last line */
    }
  }
  return { id: path.basename(file, '.jsonl'), rows };
}

const clock = (t) => new Date(t).toLocaleTimeString('en-GB', { hour12: false });
const secs = (ms) => (ms == null ? '–' : `${(ms / 1000).toFixed(1)} s`);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const p95 = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
};

function analyse(c) {
  const t0 = c.rows.length ? c.rows[0].t : 0;
  const at = (t) => `+${((t - t0) / 1000).toFixed(1)}s`;
  const timeline = [];
  const turns = []; // { heard, at, firstSoundMs, firstAnswerMs, filled }
  let open = null;
  let fillers = 0;
  let barges = 0;
  let ignored = 0;
  let lastView = null;
  let ended = null;
  const timings = [];

  for (const r of c.rows) {
    if (r.kind === 'in' && r.hook === 'onFinal') {
      const a = r.args[0] || {};
      open = { heard: a.text, at: r.t, firstSoundMs: null, firstAnswerMs: null, filled: 0 };
      turns.push(open);
      timeline.push(`${at(r.t)} **Caller** (${a.source || 'stt'}${a.lang ? `, ${a.lang}` : ''}): ${a.text}`);
    } else if (r.kind === 'in' && r.hook === 'onPlayback' && r.args[0] && r.args[0].state === 'interrupted') {
      barges += 1;
      timeline.push(`${at(r.t)} ✋ caller talked over the agent (gen ${r.args[0].genId})`);
    } else if (r.kind === 'in' && r.hook === 'onSilence') {
      timeline.push(`${at(r.t)} … caller silent (agent prompted)`);
    } else if (r.kind === 'in' && r.hook === 'onLongTurn') {
      timeline.push(`${at(r.t)} … long turn backchannel`);
    } else if (r.kind === 'out' && r.msg && r.msg.type === 'say') {
      const text = (r.msg.clauses || []).map((x) => x.text).join(' ');
      const filler = r.msg.promptId === 'v1.thinking_ack';
      if (filler) fillers += 1;
      if (open) {
        const ms = r.t - open.at;
        if (open.firstSoundMs == null) open.firstSoundMs = ms;
        if (filler) open.filled += 1;
        else if (open.firstAnswerMs == null) open.firstAnswerMs = ms;
      }
      timeline.push(`${at(r.t)} ${filler ? '_filler_' : '**Agent**'}${open ? ` (${secs(r.t - open.at)} after caller)` : ''}: ${text}`);
    } else if (r.kind === 'out' && r.msg && r.msg.type === 'ended') {
      ended = r.msg.reason;
      timeline.push(`${at(r.t)} ⏹ ended: ${r.msg.reason}${r.msg.caseRef ? ` (${r.msg.caseRef})` : ''}`);
    } else if (r.kind === 'session' && r.name === 'call.turn.ignored') {
      ignored += 1;
      timeline.push(`${at(r.t)} 🔇 ignored as ${r.data && r.data.reason} (${r.data && r.data.chars} chars)`);
    } else if (r.kind === 'session' && r.name === 'call.timing' && r.data && r.data.spans) {
      timings.push(r.data.spans);
    } else if (r.kind === 'session' && /handoff|desk|lane|resumed|paused|interrupted/.test(r.name || '')) {
      timeline.push(`${at(r.t)} · ${r.name}`);
    } else if (r.kind === 'view') {
      lastView = r.data;
    }
  }

  const waits = timings.map((s) => s.totalMs).filter(Number.isFinite);
  const endpoint = timings.map((s) => s.endpointMs).filter(Number.isFinite);
  const firstAudio = timings.map((s) => s.firstAudioMs).filter(Number.isFinite);
  const silent = waits.filter((ms) => ms > SILENT_MS).length;
  return {
    id: c.id,
    started: t0,
    durationMs: c.rows.length ? c.rows.at(-1).t - t0 : 0,
    timeline,
    turns,
    fillers,
    barges,
    ignored,
    waits,
    endpoint,
    firstAudio,
    silent,
    outcome: ended || (lastView && lastView.status) || 'unknown',
    view: lastView,
  };
}

function report(calls) {
  const out = [];
  const all = (k) => calls.flatMap((c) => c[k]);
  out.push(`# Voice test report: ${calls.length} call${calls.length === 1 ? '' : 's'}`, '');
  out.push(`Recorded ${clock(calls[0].started)} to ${clock(calls.at(-1).started + calls.at(-1).durationMs)}.`, '');
  out.push('## Summary', '');
  out.push('| | median | p95 |', '| :-- | --: | --: |');
  out.push(`| Caller stops → agent sound plays (whole wait) | ${secs(median(all('waits')))} | ${secs(p95(all('waits')))} |`);
  out.push(`| Caller stops → turn handed on (end of speech) | ${secs(median(all('endpoint')))} | ${secs(p95(all('endpoint')))} |`);
  out.push(`| Turn handed on → first audio sent | ${secs(median(all('firstAudio')))} | ${secs(p95(all('firstAudio')))} |`);
  const answers = calls.flatMap((c) => c.turns.map((t) => t.firstAnswerMs)).filter(Number.isFinite);
  out.push(`| Turn handed on → real answer (after fillers) | ${secs(median(answers))} | ${secs(p95(answers))} |`, '');
  const turnCount = calls.reduce((n, c) => n + c.turns.length, 0);
  out.push(`- Caller turns: ${turnCount}`);
  out.push(`- Waits over ${SILENT_MS / 1000} s before any sound: ${calls.reduce((n, c) => n + c.silent, 0)} of ${all('waits').length} timed turns`);
  out.push(`- Fillers said: ${calls.reduce((n, c) => n + c.fillers, 0)}`);
  out.push(`- Interruptions by the caller: ${calls.reduce((n, c) => n + c.barges, 0)}`);
  out.push(`- Finals ignored (echo / talk over the agent): ${calls.reduce((n, c) => n + c.ignored, 0)}`);
  out.push('');
  out.push('| Call | Started | Length | Turns | Outcome | Median wait | Silent waits | Fillers | Interrupts | Ignored |');
  out.push('| :-- | :-- | --: | --: | :-- | --: | --: | --: | --: | --: |');
  for (const c of calls) {
    out.push(`| ${c.id.slice(0, 8)} | ${clock(c.started)} | ${secs(c.durationMs)} | ${c.turns.length} | ${c.outcome} | ${secs(median(c.waits))} | ${c.silent} | ${c.fillers} | ${c.barges} | ${c.ignored} |`);
  }
  out.push('');
  for (const c of calls) {
    out.push(`## Call ${c.id.slice(0, 8)} (${clock(c.started)}, ${secs(c.durationMs)}, ${c.outcome})`, '');
    if (c.view) {
      const v = c.view;
      const bits = [v.job && `job: ${v.job.name}`, v.car && `car: ${v.car.name || JSON.stringify(v.car)}`, v.area && `area: ${v.area.name}`, v.lang && `lang: ${v.lang}`, v.handoffReason && `handoff: ${v.handoffReason}`].filter(Boolean);
      if (bits.length) out.push(bits.join(' · '), '');
    }
    for (const l of c.timeline) out.push(`- ${l}`);
    out.push('');
  }
  return out.join('\n');
}

function main() {
  const o = args(process.argv.slice(2));
  if (!fs.existsSync(ROOT)) {
    console.error(`No recordings yet in ${ROOT}. Start the server with VOICE_TEST_LOG=1 and make a call.`);
    process.exit(1);
  }
  const day = o.day || (o.last ? fs.readdirSync(ROOT).sort().at(-1) : new Date().toISOString().slice(0, 10));
  const dir = path.join(ROOT, day || '');
  if (!day || !fs.existsSync(dir)) {
    console.error(`No recordings for ${day}.`);
    process.exit(1);
  }
  let calls = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => analyse(readCall(path.join(dir, f))))
    .filter((c) => c.timeline.length)
    .sort((a, b) => a.started - b.started);
  if (o.since) {
    const [h, m] = o.since.split(':').map(Number);
    const from = new Date(`${day}T00:00:00`);
    from.setHours(h, m || 0, 0, 0);
    calls = calls.filter((c) => c.started >= from.getTime());
  }
  if (o.last) calls = calls.slice(-o.last);
  if (!calls.length) {
    console.error('No calls match.');
    process.exit(1);
  }
  process.stdout.write(`${report(calls)}\n`);
}

if (require.main === module) main();
module.exports = { analyse, report, readCall };
