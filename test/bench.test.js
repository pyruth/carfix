'use strict';

// scripts/bench-voice.js: the pure parts, then a whole run against an in-process
// voice server with fake ears and a fake mouth (no keys, nothing paid).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('./voice-helpers'); // blanks the keys before anything reads config
const bench = require('../scripts/bench-voice');

/* ---------- pure parts ---------- */

test('stages come from the moments of one turn', () => {
  const s = bench.stagesOf({ stopped: 1000, lastFinal: 1400, handed: 1750, say: 1800, firstAudio: 2300, firstPlayable: 2450 });
  assert.equal(s.endpoint, 750); // to the hand-over, so the merger's hold is in it
  assert.equal(s.think, 50);
  assert.equal(s.voice, 500);
  assert.equal(s.total, 1300);
  assert.equal(s.stt, 400);
  assert.equal(s.hold, 350);
  assert.equal(s.playable, 1450);
  assert.equal(s.endpoint + s.think + s.voice, s.total);
  // Without `state processing` the last final stands in; a missing moment leaves its stages empty.
  const t = bench.stagesOf({ stopped: 0, lastFinal: 500, handed: null, say: 900, firstAudio: null });
  assert.equal(t.endpoint, 500);
  assert.equal(t.think, 400);
  assert.equal(t.voice, null);
  assert.equal(t.total, null);
});

test('median and nearest-rank percentile', () => {
  assert.equal(bench.median([5, 1, 3]), 3);
  assert.equal(bench.median([4, 1, 3, 2]), 2.5);
  assert.equal(bench.median([]), null);
  assert.equal(bench.median([null, 7, undefined]), 7);
  const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(bench.percentile(hundred, 95), 95);
  assert.equal(bench.percentile(hundred, 50), 50);
  assert.equal(bench.percentile([10, 20, 30], 95), 30);
  assert.equal(bench.percentile([42], 95), 42);
  assert.deepEqual(bench.summarize([300, 100, 200]), { n: 3, median: 200, p95: 300, best: 100, worst: 300 });
  assert.deepEqual(bench.summarize([]), { n: 0, median: null, p95: null, best: null, worst: null });
});

test('word match rate: punctuation and case do not count, missing and extra words do', () => {
  assert.equal(bench.wordMatch('My brakes are squeaking.', 'my brakes are squeaking'), 1);
  assert.equal(bench.wordMatch('Yes.', 'Yes'), 1);
  assert.equal(bench.wordMatch('My brakes are squeaking.', 'my brakes squeaking'), 0.75);
  assert.equal(bench.wordMatch('Creta.', 'Creta please now'), 0.333);
  assert.equal(bench.wordMatch('Creta.', ''), 0);
  assert.equal(bench.wordMatch('கிரெட்டா.', 'கிரெட்டா'), 1); // Tamil letters and vowel signs are kept
  assert.equal(bench.wordMatch('ஆமா, புக் பண்ணுங்க.', 'ஆமா புக் பண்ணுங்க'), 1);
});

test('arguments', () => {
  const d = bench.parseArgs([]);
  assert.equal(d.url, null);
  assert.equal(d.runs, 1);
  assert.equal(d.target, 800);
  assert.equal(d.label, 'run');
  assert.equal(d.langs, null);
  const o = bench.parseArgs(['--url', 'https://carfix.example.com/', '--langs', 'en, ta', '--runs', '3', '--label', 'fast rules!', '--target=700', '--pass', 'p']);
  assert.equal(o.url, 'https://carfix.example.com');
  assert.deepEqual(o.langs, ['en', 'ta']);
  assert.equal(o.runs, 3);
  assert.equal(o.label, 'fast-rules-');
  assert.equal(o.target, 700);
  assert.equal(o.pass, 'p');
  assert.deepEqual(bench.parseArgs(['--compare', 'a.json', 'b.json']).compare, ['a.json', 'b.json']);
  assert.throws(() => bench.parseArgs(['--runs', '0']), /positive/);
  assert.throws(() => bench.parseArgs(['--url', 'carfix.in']), /http/);
  assert.throws(() => bench.parseArgs(['--url']), /needs a value/);
  assert.throws(() => bench.parseArgs(['--compare', 'a.json']), /needs a value/);
  assert.throws(() => bench.parseArgs(['--fast']), /unknown option/);
});

test('WAV in and out, frames, and where the speech stops', () => {
  const pcm = new Int16Array(16000 * 0.5);
  for (let i = 1600; i < 6400; i++) pcm[i] = Math.round(8000 * Math.sin(i / 5)); // speech from 0.1 s to 0.4 s
  const back = bench.readWav(bench.writeWav(pcm));
  assert.deepEqual(Array.from(back), Array.from(pcm));
  const { frames, lastSpeech } = bench.clipFrames(back);
  assert.equal(frames.length, 9); // 0.5 s in 60 ms frames, the last one padded
  assert.ok(frames.every((f) => f.length === 1920));
  assert.equal(lastSpeech, 6); // 0.36 to 0.42 s still has speech; 0.42 s on is silent

  // A 48 kHz stereo recording becomes 16 kHz mono.
  const n = 4800;
  const data = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    data.writeInt16LE(1000, i * 4);
    data.writeInt16LE(3000, i * 4 + 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(2, 22);
  head.writeUInt32LE(48000, 24);
  head.writeUInt32LE(48000 * 4, 28);
  head.writeUInt16LE(4, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(data.length, 40);
  const mono = bench.readWav(Buffer.concat([head, data]));
  assert.equal(mono.length, 1600);
  assert.ok(Math.abs(mono[100] - 2000) <= 1);
  assert.throws(() => bench.readWav(Buffer.from('not audio at all')), /not a WAV/);
});

test('MP3 play length from its frame headers', () => {
  // MPEG-2 Layer III, 24 kHz, 32 kbps, no padding: 576 samples (24 ms) in 96 bytes a frame.
  const frame = Buffer.alloc(96);
  frame[0] = 0xff;
  frame[1] = 0xf3;
  frame[2] = 0x44;
  const ten = Buffer.concat(Array.from({ length: 10 }, () => frame));
  assert.equal(bench.mp3DurationMs(ten), 240);
  assert.equal(bench.mp3DurationMs(Buffer.alloc(1000, 7)), null);
});

/** Results as summarizeTurns sees them. */
const turn = (lang, kind, total, extra = {}) => ({
  lang,
  kind,
  match: 1,
  stages: { endpoint: total * 0.4, think: total * 0.2, voice: total * 0.4, total, stt: 1, hold: 1, playable: total + 50 },
  ...extra,
});

test('tables: one per language and kind, the share at the target, and the slowest stage', () => {
  const turns = [turn('en', 'rules', 700), turn('en', 'rules', 900), turn('en', 'rules', 1500, { match: 0.5 }), turn('en', 'model', 5000), turn('ta', 'rules', 1000), { lang: 'ta', kind: 'rules', error: 'timed out', stages: {} }];
  turns[3].stages = { endpoint: 600, think: 4000, voice: 400, total: 5000 };
  const groups = bench.summarizeTurns(turns, 800);
  assert.deepEqual(groups.map((g) => `${g.lang}/${g.kind}`), ['en/model', 'en/rules', 'ta/rules']);
  const enRules = groups[1];
  assert.equal(enRules.turns, 3);
  assert.equal(enRules.atTarget, 1);
  assert.equal(enRules.stages.total.median, 900);
  assert.equal(enRules.wordMatch, 0.833);
  assert.equal(groups[0].slowest, 'think');
  assert.equal(groups[2].failed, 1);

  const text = bench.formatGroup(enRules, 800);
  assert.match(text, /^en · rules · 3 turns · at or under 800 ms: 1 of 3 \(33%\) · words heard right: 83%/);
  assert.match(text, /TOTAL\s+900\s+1,500\s+700\s+1,500/);
  assert.match(bench.formatGroup(groups[2], 800), /1 without a reply/);

  const slow = bench.overallSlowest(turns);
  assert.equal(slow.stage, 'think');
  const report = bench.formatReport({ target: 800, summary: { groups, slowest: slow } });
  assert.match(report, /Slowest stage: think \(\d+% of all waiting/);
});

test('compare: the two side by side with the change per stage', () => {
  const a = { label: 'baseline', startedAt: '2026-12-13T10:00:00Z', target: 800, summary: { groups: bench.summarizeTurns([turn('en', 'rules', 1500), turn('en', 'model', 5000), turn('ta', 'rules', 1600)], 800) } };
  const b = { label: 'fast', startedAt: '2026-12-13T11:00:00Z', target: 800, summary: { groups: bench.summarizeTurns([turn('en', 'rules', 750), turn('en', 'model', 2500), turn('hi', 'rules', 900)], 800) } };
  const out = bench.formatCompare(a, b);
  assert.match(out, /^A: baseline \(2026-12-13 10:00\)/);
  assert.match(out, /en · rules · at or under 800 ms: A 0% → B 100%/);
  assert.match(out, /TOTAL\s+1,500\s+750\s+-750 \(-50%\)/);
  assert.match(out, /endpoint\s+600\s+300\s+-300 \(-50%\)/);
  assert.match(out, /ta\/rules: only in A/);
  assert.match(out, /hi\/rules: only in B/);
});

test('the script in bench/lines.json follows the booking flow in every language', () => {
  const doc = bench.loadLines(path.join(__dirname, '..', 'bench', 'lines.json'));
  assert.deepEqual(Object.keys(doc.languages).sort(), ['en', 'ta']);
  for (const [lang, block] of Object.entries(doc.languages)) {
    for (const c of block.calls) {
      assert.deepEqual(c.lines.map((l) => l.step), ['problem', 'car', 'area', 'choose', 'anythingElse'], `${lang}/${c.name}`);
      assert.ok(c.lines.some((l) => l.kind === 'rules'));
    }
    assert.ok(block.calls.some((c) => c.lines.some((l) => l.kind === 'model')), `${lang} has a turn that needs Claude`);
  }
});

/* ---------- a whole run, offline ---------- */

/** Fake ears: hear speech by its loudness, and say the next scripted line when it stops. */
function scriptedEars(scripts) {
  return (opts) => {
    const texts = scripts.shift() || [];
    let speaking = false;
    let quiet = 0;
    return {
      push(pcm) {
        let sum = 0;
        for (let i = 0; i + 1 < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
        const loud = Math.sqrt(sum / (pcm.length / 2)) > 300;
        if (loud) {
          if (!speaking) opts.onSpeechStart();
          speaking = true;
          quiet = 0;
          return;
        }
        if (speaking && ++quiet >= 3) {
          speaking = false;
          opts.onSpeechEnd();
          opts.onFinal({ text: texts.shift() || '', lang: opts.lang });
        }
      },
      close() {},
    };
  };
}

/** The app's two routes the benchmark uses, plus the voice socket running call.js. */
async function benchServer(scripts) {
  const session = require('../server/voice/session');
  const { createCallConductorFactory } = require('../server/voice/call-conductor');
  const server = http.createServer((req, res) => {
    const json = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.method === 'GET' && req.url === '/api/config') return json(200, { brain: 'rules', speech: 'fake' });
    if (req.method === 'POST' && req.url === '/api/voice/sessions') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const { lang } = JSON.parse(body || '{}');
        const s = session.createSession({ role: 'customer', sub: `anon-bench-${Math.random().toString(16).slice(2)}`, lang, direction: 'inbound' });
        json(200, { sessionId: s.sessionId, token: s.token, wsUrl: session.wsUrlFor(req, s.wsPath), expiresAt: s.expiresAt });
      });
      return null;
    }
    return json(404, { error: 'Not found' });
  });
  const gateway = session.attach(server, {
    log: h.quietLog(),
    createConductor: createCallConductorFactory(),
    createEars: scriptedEars(scripts),
    mouth: h.fakeMouth(),
    options: { holds: { short: 40, long: 80 } },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      gateway.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('a whole run against an in-process server completes and writes a result file', { timeout: 120_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-test-'));
  const linesFile = path.join(__dirname, '..', 'bench', 'lines.json');
  const doc = bench.loadLines(linesFile);
  const langs = ['en', 'ta'];
  // A clip per line: 0.3 s of tone between short silences, made here instead of by Sarvam.
  let made = 0;
  const makeClip = async () => {
    made++;
    const pcm = new Int16Array(16000 * 0.5);
    for (let i = 1600; i < 6400; i++) pcm[i] = Math.round(6000 * Math.sin(i / 4));
    return pcm;
  };
  // The ears hear each call's lines in order (rules only here, so no follow-up questions).
  const scripts = langs.flatMap((lang) => doc.languages[lang].calls.map((c) => c.lines.map((l) => l.text)));
  const srv = await benchServer(scripts);
  const logs = [];
  try {
    const opts = { ...bench.parseArgs(['--url', srv.url, '--langs', 'en,ta', '--label', 'offline', '--pass', 'x', '--gap', '30']) };
    Object.assign(opts, { clips: path.join(dir, 'clips'), out: path.join(dir, 'results'), makeClip, playScale: 0.02, replyTimeoutMs: 8000, log: (l) => logs.push(l) });
    const { result, file } = await bench.run(opts);

    assert.equal(made, 22, 'every missing clip is made once');
    assert.ok(fs.existsSync(path.join(dir, 'clips', 'ta', 'creta.wav')));
    assert.ok(fs.existsSync(file));
    assert.match(path.basename(file), /^offline-\d{4}-\d\d-\d\dT[\d-]+Z\.json$/);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.label, 'offline');
    assert.deepEqual(saved.server.config, { brain: 'rules', speech: 'fake' });
    assert.deepEqual(saved.server.timing, { unavailable: 404 }, 'a missing timing route does not fail the run');

    assert.equal(result.calls.length, 4);
    for (const c of result.calls) {
      assert.equal(c.error, null, `${c.lang}/${c.call}: ${c.error}`);
      assert.deepEqual(c.ended, { reason: 'booked', caseRef: c.ended.caseRef }, `${c.lang}/${c.call}`);
    }
    assert.equal(result.turns.length, 20);
    for (const t of result.turns) {
      assert.equal(t.error, undefined, `${t.lang}/${t.line}: ${t.error}`);
      for (const s of bench.STAGES) assert.ok(Number.isFinite(t.stages[s]) && t.stages[s] >= 0, `${t.lang}/${t.line} ${s} = ${t.stages[s]}`);
      assert.ok(Math.abs(t.stages.endpoint + t.stages.think + t.stages.voice - t.stages.total) <= 1);
      assert.ok(t.stages.playable >= t.stages.total, `${t.lang}/${t.line}: the first whole clause comes after its first chunk`);
      assert.equal(t.match, 1);
    }
    assert.deepEqual(result.turns.filter((t) => t.lang === 'en' && t.call === 'clear').map((t) => t.reply.promptId), ['v1.car', 'v1.area', 'v1.choose', 'v1.anythingElse', 'v1.booked']);
    assert.deepEqual(result.summary.groups.map((g) => `${g.lang}/${g.kind}`), ['en/model', 'en/rules', 'ta/model', 'ta/rules']);
    assert.match(bench.formatReport(result), /Slowest stage: /);

    // The second run finds every clip and makes none.
    made = 0;
    await bench.ensureClips(doc, langs, path.join(dir, 'clips'), { make: makeClip, log: () => {} });
    assert.equal(made, 0);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
