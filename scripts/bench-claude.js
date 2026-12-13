'use strict';

/**
 * Compare Claude setups on the same caller lines: how long each Claude turn takes,
 * how many tokens it writes, and what the call ends up understanding.
 *
 *   node scripts/bench-claude.js                    every setup below, one after another
 *   node scripts/bench-claude.js haiku-compact      one setup (or several, space-separated)
 *
 * Each setup runs in its own process (the settings are read once at start), with the
 * real Claude key from .env, an in-memory database and no Supabase, so nothing real
 * is booked. Writes bench/claude-<date>.json and prints a table.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SETUPS = {
  'haiku-full': { CARFIX_CLAUDE_MODEL: 'claude-haiku-5-5', CARFIX_CLAUDE_COMPACT: '' },
  'haiku-compact': { CARFIX_CLAUDE_MODEL: 'claude-haiku-5-5', CARFIX_CLAUDE_COMPACT: 'true' },
  'sonnet-full': { CARFIX_CLAUDE_MODEL: 'claude-sonnet-5-5', CARFIX_CLAUDE_COMPACT: '', CARFIX_CLAUDE_EFFORT: 'low' },
  'sonnet-compact': { CARFIX_CLAUDE_MODEL: 'claude-sonnet-5-5', CARFIX_CLAUDE_COMPACT: 'true', CARFIX_CLAUDE_EFFORT: 'low' },
  // Opus 5.5 cannot turn thinking off; low effort keeps it short.
  'opus-compact': { CARFIX_CLAUDE_MODEL: 'claude-opus-5-5', CARFIX_CLAUDE_COMPACT: 'true', CARFIX_CLAUDE_EFFORT: 'low' },
};

// Lines from the live test calls of 13 Dec, plus English and Hindi ones.
const CALLS = [
  { lang: 'ta', lines: ['Car-la vandi oda maattengudhu. Start aagalla.', 'Magna R', 'Koramangala', 'என்னைக்கு?', 'சரி'] },
  { lang: 'ta', lines: ['So naanga Bengaluru-la irukkom. Side mirror udainju pochu.', 'பழைய காரு, 2015 மாடல்', 'Indiranagar', 'இல்லை, எனக்கு ஃப்ரைடே 5 ஓ கிளாக் வேணும்', 'சரி'] },
  { lang: 'en', lines: ['my car makes a grinding noise when I brake and the AC smells weird too', "it's a 2019 Hyundai Venue", 'HSR Layout', 'why is it so expensive', 'ok book it'] },
  { lang: 'en', lines: ['the engine light came on and the car jerks when I accelerate', 'Maruti Baleno', 'I am at Whitefield', 'can you come tomorrow evening', 'yes'] },
  { lang: 'hi', lines: ['gaadi garam ho rahi hai aur thoda dhuan aa raha hai', 'Swift Dzire 2017', 'Jayanagar', 'haan theek hai'] },
];

function runOne() {
  // Child: one setup.
  process.env.DATABASE_FILE = ':memory:';
  process.env.SUPABASE_URL = '';
  process.env.SUPABASE_SECRET_KEY = '';
  process.env.SUPABASE_PUBLISHABLE_KEY = '';
  process.env.SARVAM_API_KEY = '';
  const call = require('../server/call');
  call.setClock(() => new Date('2026-12-15T05:30:00Z')); // a Tuesday, 11 am in Bengaluru
  (async () => {
    const out = [];
    for (const c of CALLS) {
      const first = call.startCall({ lang: c.lang, visitor: 'bench' });
      const says = [];
      let last = first;
      for (const line of c.lines) {
        last = await call.handleTurn(first.callId, line);
        says.push(last.say);
      }
      const v = call.getCall(first.callId);
      out.push({
        lang: c.lang,
        turns: v.turnLog.map((t) => ({ step: t.step, by: t.by, ms: t.ms, out: t.tokens ? t.tokens.output : null })),
        jobs: v.jobs,
        car: v.car && v.car.name,
        area: v.area && v.area.name,
        booked: (v.bookingsMade || []).map((b) => b.slot),
        status: v.status,
        lastSay: says[says.length - 1],
      });
    }
    process.stdout.write(JSON.stringify(out));
  })().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
}

function main() {
  const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(SETUPS);
  const results = {};
  for (const name of names) {
    process.stderr.write(`running ${name}...\n`);
    const raw = execFileSync(process.execPath, [__filename, '--child'], { env: { ...process.env, ...SETUPS[name] }, maxBuffer: 1 << 24 });
    results[name] = JSON.parse(raw.toString());
  }
  const rows = [];
  for (const [name, calls] of Object.entries(results)) {
    const ct = calls.flatMap((c) => c.turns.filter((t) => t.by === 'claude'));
    rows.push({
      setup: name,
      claudeTurns: ct.length,
      medianMs: median(ct.map((t) => t.ms)),
      maxMs: Math.max(...ct.map((t) => t.ms)),
      medianOutTokens: median(ct.map((t) => t.out)),
      booked: calls.filter((c) => c.booked.length).length + '/' + calls.length,
    });
  }
  console.table(rows);
  for (const [name, calls] of Object.entries(results)) {
    console.log(`\n${name}`);
    for (const c of calls) console.log(`  ${c.lang} jobs=${c.jobs.join('+')} car=${c.car} area=${c.area} booked=${c.booked.join(',') || '-'} status=${c.status}`);
  }
  const dir = path.join(__dirname, '..', 'bench');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `claude-${new Date().toISOString().slice(0, 10)}.json`);
  fs.writeFileSync(file, JSON.stringify({ rows, results }, null, 2));
  console.log(`\nsaved ${path.relative(process.cwd(), file)}`);
}

if (process.argv[2] === '--child') runOne();
else main();
