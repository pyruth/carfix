/*
  Dev only: made-up answers for the Voice AI page, used when the address has
  ?mock=1 (public/desk/voiceai.js). The shapes follow the Voice AI contract
  (overview, calls with cost and delays, the replay set and runs), so the
  layout can be checked before the server routes exist. Never loaded otherwise.
*/

const NOW = Date.now();
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const V_OLD = 'a41c9e07';
const V_NEW = 'f3d20b6c';

const SERVICES = ['wash', 'breakdown', 'battery'];
const LANGS = ['hi', 'en', 'ta', 'kn', 'te'];
const OUTCOMES = ['paid', 'paid', 'paid', 'quoted_not_picked', 'handover', 'paid', 'picked_not_paid', 'paid', 'dropped', 'paid', 'status_given', 'paid'];

function turns(n, seed) {
  return Array.from({ length: n }, (_, i) => {
    const claude = (seed + i) % 3 === 0;
    const endpointMs = 280 + ((seed * 37 + i * 53) % 260);
    const conductorMs = claude ? 650 + ((seed * 91 + i * 17) % 900) : 25 + ((seed + i * 7) % 40);
    const firstAudioMs = 240 + ((seed * 13 + i * 29) % 220);
    const deliveryMs = 60 + ((seed * 7 + i * 11) % 90);
    return { turnSeq: i + 1, lane: claude ? 'claude' : 'rules', endpointMs, conductorMs, firstAudioMs, deliveryMs, totalMs: endpointMs + conductorMs + firstAudioMs + deliveryMs };
  });
}
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const p90 = (xs) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.9))];

function makeCall(i) {
  const outcome = OUTCOMES[i % OUTCOMES.length];
  const booked = outcome === 'paid';
  const t = turns(4 + (i % 4), i + 3);
  const input = 1800 + i * 210;
  const cacheRead = 5200 + (i % 3) * 900;
  const cacheWrite = i % 4 === 0 ? 2400 : 0;
  const output = 220 + i * 31;
  const claude = Math.round(((input * 1 + cacheRead * 0.1 + cacheWrite * 1.25 + output * 5) / 1e6) * 85 * 10000) / 10000;
  const listenSec = 38 + i * 6.5;
  const chars = 540 + i * 70;
  const listening = Math.round((listenSec / 3600) * 30 * 10000) / 10000;
  const speaking = Math.round((chars / 10000) * 15 * 10000) / 10000;
  const total = Math.round((claude + listening + speaking) * 10000) / 10000;
  const points = outcome === 'dropped' ? 7 : outcome === 'handover' ? 5 : outcome === 'quoted_not_picked' ? 3 : outcome === 'picked_not_paid' ? 2 : i % 5 === 1 ? 1 : 0;
  const reasons = points >= 5 ? ['Caller hung up before paying', 'Two turns not understood'] : points >= 2 ? ['Quoted, nothing picked'] : points ? ['One “say that again”'] : [];
  return {
    callId: `call-mock-${i + 1}`,
    jobId: booked ? `job-mock-${i + 1}` : null,
    service: SERVICES[i % 3],
    lang: LANGS[i % LANGS.length],
    kind: 'booking',
    startedAt: ago(8 + i * 37),
    endedAt: ago(6 + i * 37),
    seconds: 70 + i * 9,
    outcome,
    booked,
    points,
    reasons,
    breakdown: reasons.map((label, k) => ({ label, points: k === 0 ? points - (reasons.length > 1 ? 2 : 0) : 2 })),
    handover: outcome === 'handover' ? { reason: 'asked' } : null,
    promptVersion: i < 5 ? V_NEW : V_OLD,
    costTotal: total,
    medianMs: median(t.map((x) => x.totalMs)),
    p90Ms: p90(t.map((x) => x.totalMs)),
    usage: { claude: { model: 'claude-haiku-5-5', calls: t.filter((x) => x.lane === 'claude').length, input, cacheRead, cacheWrite, output }, listenSec, spoken: { 'bulbul:v2': chars } },
    cost: { claude, listening, speaking, total },
    delays: { turns: t, medianMs: median(t.map((x) => x.totalMs)), p90Ms: p90(t.map((x) => x.totalMs)) },
    transcript: [
      { who: 'agent', text: 'नमस्ते, CarFix से बोल रही हूँ। आपकी गाड़ी को क्या चाहिए?', en: 'Hello, this is CarFix. What does your car need?' },
      { who: 'caller', text: 'गाड़ी स्टार्ट नहीं हो रही, बैटरी लगती है।', en: 'The car won’t start, I think it’s the battery.', lane: 'rules' },
      { who: 'agent', text: 'जंप स्टार्ट ₹499, नई बैटरी ₹4,200 से। कौन सा?', en: 'Jump start ₹499, a new battery from ₹4,200. Which one?' },
      { who: 'caller', text: 'पहले वाला, जंप स्टार्ट।', en: 'The first one, jump start.', lane: i % 3 === 0 ? 'claude' : 'rules' },
      { who: 'agent', text: 'ठीक है, ₹499। स्क्रीन पर Pay दबाइए।', en: 'OK, ₹499. Tap Pay on your screen.' },
    ],
    missed: [],
  };
}

const CALLS = Array.from({ length: 12 }, (_, i) => makeCall(i));
let extra = 0;

/** A made-up call.summary, for the live line in mock mode. */
export function nextSummary() {
  const c = makeCall((extra += 1) + 2);
  c.callId = `call-mock-live-${extra}`;
  c.startedAt = ago(2);
  c.endedAt = new Date().toISOString();
  CALLS.unshift(c);
  return c;
}

function overview() {
  const n = CALLS.length;
  const booked = CALLS.filter((c) => c.booked).length;
  const costTotal = CALLS.reduce((a, c) => a + c.costTotal, 0);
  const group = (keyOf) => {
    const m = new Map();
    for (const c of CALLS) {
      const k = keyOf(c);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(c);
    }
    return [...m].map(([key, cs]) => ({ key, calls: cs.length, booked: cs.filter((c) => c.booked).length, bookingRate: cs.filter((c) => c.booked).length / cs.length, costPerCall: cs.reduce((a, c) => a + c.costTotal, 0) / cs.length, medianMs: median(cs.map((c) => c.medianMs)) }));
  };
  return {
    ok: true,
    range: 'week',
    sample: true,
    calls: n,
    booked,
    bookingRate: booked / n,
    costTotal,
    costPerCall: costTotal / n,
    costPerBooking: costTotal / booked,
    costSplit: { claude: CALLS.reduce((a, c) => a + c.cost.claude, 0), listening: CALLS.reduce((a, c) => a + c.cost.listening, 0), speaking: CALLS.reduce((a, c) => a + c.cost.speaking, 0) },
    delay: { medianMs: median(CALLS.map((c) => c.medianMs)), p90Ms: p90(CALLS.map((c) => c.p90Ms)) },
    handoverRate: CALLS.filter((c) => c.handover).length / n,
    fallbackRate: 0.04,
    byService: group((c) => c.service),
    byLang: group((c) => c.lang),
    byPrompt: group((c) => c.promptVersion).map((g) => ({ version: g.key, firstAt: g.key === V_NEW ? ago(190) : ago(2900), calls: g.calls, booked: g.booked, bookingRate: g.bookingRate, costPerCall: g.costPerCall, medianMs: g.medianMs })),
    fixNext: [
      { reason: 'Caller hung up before paying', calls: 3, costTotal: 4.12, exampleCallId: 'call-mock-9' },
      { reason: 'Quoted, nothing picked', calls: 2, costTotal: 2.6, exampleCallId: 'call-mock-4' },
      { reason: 'Turn not understood', calls: 2, costTotal: 2.31, exampleCallId: 'call-mock-5' },
    ],
    replay: RUNS[0] ? { runId: RUNS[0].runId, at: RUNS[0].at, promptVersion: RUNS[0].promptVersion, passed: RUNS[0].passed, total: RUNS[0].total } : null,
  };
}

const caseOf = (c, savedAt, by) => ({
  callId: c.callId,
  savedAt,
  by,
  lang: c.lang,
  kind: c.kind,
  service: c.service,
  jobId: c.jobId,
  sample: true,
  promptVersion: c.promptVersion,
  lines: c.transcript.filter((t) => t.who === 'caller').map((t) => ({ who: 'caller', text: t.text, lang: c.lang, en: t.en })),
  start: null,
  expect: { booked: c.booked, service: c.service, option: c.booked ? { index: 0, id: 'jump', title: 'Jump start' } : null, outcome: c.outcome },
});
const SET = CALLS.slice(0, 6).map((c, i) => caseOf(c, ago(300 - i * 20), 'Meena'));
const RUNS = [
  { runId: 'run-3', at: ago(25), by: 'Meena', claude: true, promptVersion: V_NEW, passed: 5, total: 6, ms: 210, results: SET.map((x, i) => ({ callId: x.callId, pass: i !== 3, diffs: i === 3 ? ['Booked before, not now', 'Picked option 2, expected 1'] : [] })) },
  { runId: 'run-2', at: ago(200), by: 'Anjali', claude: false, promptVersion: V_OLD, passed: 3, total: 6, ms: 180, results: SET.map((x, i) => ({ callId: x.callId, pass: i % 2 === 0, diffs: i % 2 ? ['Handed over before, booked now'] : [] })) },
  { runId: 'run-1', at: ago(1500), by: 'Meena', claude: false, promptVersion: V_OLD, passed: 3, total: 5, ms: 160, results: SET.slice(0, 5).map((x, i) => ({ callId: x.callId, pass: i < 3, diffs: i < 3 ? [] : ['Service wash, expected battery'] })) },
];

const LESSONS = [
  { id: 'ls-m1', callId: 'call-mock-9', tag: 'rules_words', text: 'Add “dusra wala” to the Hindi pick words.', by: 'Meena', at: ago(120), fixed: false, call: { kind: 'booking', lang: 'hi' } },
  { id: 'ls-m2', callId: 'call-mock-5', tag: 'speed', text: 'Claude took 1.6 s on the size question: answer it from the car list.', by: 'Anjali', at: ago(400), fixed: true, fixedAt: ago(200), fixedBy: 'Sanjay', call: { kind: 'booking', lang: 'ta' } },
];

const err = (status, message, more = {}) => Object.assign(new Error(message), { status, ...more });

/** Answer a desk fetch like the server would. */
export function answer(path, body, method) {
  const url = new URL(path, location.origin);
  const p = url.pathname;
  if (p === '/api/od/desk/overview') return { ...overview(), range: url.searchParams.get('range') || 'week' };
  if (p === '/api/od/desk/calls') {
    const sort = url.searchParams.get('sort');
    const rows = [...CALLS].sort(sort === 'worst' ? (a, b) => b.points - a.points : (a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    return { ok: true, sample: true, calls: rows.slice(0, Number(url.searchParams.get('limit')) || 100).map(({ transcript, usage, cost, delays, ...r }) => r) };
  }
  if (p.startsWith('/api/od/desk/calls/')) {
    const id = decodeURIComponent(p.split('/').pop());
    const c = CALLS.find((x) => x.callId === id);
    if (!c) throw err(404, 'not_found', { what: 'call' });
    return { ok: true, call: c, lessons: [] };
  }
  if (p === '/api/od/desk/lessons') return { ok: true, lessons: LESSONS };
  if (p === '/api/od/desk/replay') return { ok: true, set: SET, runs: RUNS };
  if (p === '/api/od/desk/replay/set' && method !== 'DELETE') {
    const ids = body.samples ? CALLS.map((c) => c.callId) : body.callIds || [];
    if (ids.some((id) => !CALLS.some((c) => c.callId === id))) throw err(404, 'not_found', { what: 'call' });
    for (const id of ids) if (!SET.some((x) => x.callId === id)) SET.unshift(caseOf(CALLS.find((x) => x.callId === id), new Date().toISOString(), 'You'));
    return { ok: true, set: SET };
  }
  if (p.startsWith('/api/od/desk/replay/set/') && method === 'DELETE') {
    const id = decodeURIComponent(p.split('/').pop());
    const i = SET.findIndex((x) => x.callId === id);
    if (i >= 0) SET.splice(i, 1);
    return { ok: true, set: SET };
  }
  if (p === '/api/od/desk/replay/run') {
    if (!SET.length) throw err(409, 'not_allowed', { reason: 'empty' });
    return new Promise((resolve) =>
      setTimeout(() => {
        const run = { runId: `run-${RUNS.length + 1}`, at: new Date().toISOString(), by: 'You', claude: true, promptVersion: V_NEW, passed: SET.length, total: SET.length, ms: 2400, results: SET.map((x) => ({ callId: x.callId, pass: true, diffs: [] })) };
        RUNS.unshift(run);
        resolve({ ok: true, run });
      }, 1200),
    );
  }
  throw err(404, 'Not found');
}
