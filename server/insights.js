'use strict';

/**
 * The numbers pages on the service desk, worked out from saved calls and
 * bookings: Analytics (how calls turn into visits), AI and cost (what the
 * assistant's services cost, and who answers each step), and the Team.
 *
 * Everything is counted, never estimated. When there is too little to say
 * something, the line is left out.
 */

const config = require('./config');
const budget = require('./budget');
const bookings = require('./bookings');
const costs = require('./costs');
const pricing = require('./pricing');
const staff = require('./staff');
const { LANGUAGE_NAMES } = staff;
/** English name from the language code: calls saved earlier carry the name in its own script. */
const langOf = (c) => LANGUAGE_NAMES[c.languageId] || c.language;

const DAY_MS = 24 * 60 * 60 * 1000;
const IST_MS = 5.5 * 60 * 60 * 1000;

const dayStart = (date) => Date.parse(`${date}T00:00:00+05:30`);
const istHour = (ms) => new Date(ms + IST_MS).getUTCHours();
const istDay = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 10);
const sum = (list, f = (x) => x) => list.reduce((a, x) => a + (f(x) || 0), 0);
const avg = (list) => (list.length ? sum(list) / list.length : null);
const pct = (n, d) => (d ? Math.round((100 * n) / d) : null);

/* ---------- how a call ended ---------- */

const inbound = (c) => c.kind !== 'reminder';
const isBooked = (c) => c.status === 'booked' || Boolean(c.desk && c.desk.outcome === 'booked');
const finished = (c) => c.status !== 'in_progress' && c.status !== 'abandoned';
// Sorted without a person: booked, priced, or told we're not in their city yet, by the assistant alone.
const byAssistant = (c) => ['booked', 'quoted', 'not_served'].includes(c.status);

function ending(c) {
  if (isBooked(c)) return 'booked';
  if (c.status === 'quoted') return 'quoted';
  if (c.status === 'not_served') return 'not_served';
  if (c.status === 'handoff') return 'handoff';
  if (c.status === 'in_progress') return 'live';
  return 'hung_up';
}

const pickUpSec = (c) => (c.takenBy && c.takenBy.at && c.handedAt ? Math.max(0, Math.round((c.takenBy.at - c.handedAt) / 1000)) : null);

/* ---------- the rail: the assistant today ---------- */

function today(calls, now = Date.now()) {
  const start = dayStart(istDay(now));
  const list = calls.filter((c) => c.startedAt >= start);
  const ins = list.filter(inbound);
  const done = ins.filter(finished);
  return {
    calls: ins.length,
    sortedPct: pct(done.filter(byAssistant).length, done.length),
    spend: Math.round(sum(list, (c) => costs.callCost(c.usage).total)),
  };
}

/* ---------- Analytics ---------- */

const RANGES = { today: 1, week: 7, month: 30 };

function rangeOf(range, now) {
  const days = RANGES[range] || 7;
  const lastDay = istDay(now);
  const firstDay = bookings.addDays(lastDay, -(days - 1));
  return { days, firstDay, lastDay, from: dayStart(firstDay), to: dayStart(bookings.addDays(lastDay, 1)) };
}

const dateText = (date, opts) => new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', ...opts }).format(new Date(`${date}T00:00:00Z`));
const hourText = (h) => `${h % 12 || 12} ${h < 12 ? 'am' : 'pm'}`;

function topicOf(c) {
  const code = c.job && (c.job.codes ? c.job.codes[0] : c.job.code);
  const name = code ? pricing.jobName(code, 'en') : null;
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : null;
}

function analytics(range = 'week', now = Date.now()) {
  const r = rangeOf(range, now);
  const before = { from: r.from - r.days * DAY_MS, to: r.from };
  const all = bookings.callsSince(before.from, r.to).filter(inbound);
  const calls = all.filter((c) => c.startedAt >= r.from);
  const prev = all.filter((c) => c.startedAt < r.from);
  const booked = calls.filter(isBooked);
  const prevBooked = prev.filter(isBooked);
  const done = calls.filter(finished);

  // Visits: done in the range, and booked for the days to come.
  const visits = bookings.visitsBetween(r.firstDay, bookings.addDays(r.lastDay, 30));
  const visitsDone = visits.filter((b) => b.status === 'done' && b.slot.date <= r.lastDay).length;
  // Still to come: today's open visits as well as later days.
  const coming = visits.filter((b) => !['done', 'cancelled'].includes(b.status) && b.slot.date >= r.lastDay).length;
  const byId = new Map(bookings.bookingsSince(r.from - 30 * DAY_MS).map((b) => [b.id, b]));

  // Calls each day (or each hour, for today).
  let series;
  if (r.days === 1) {
    const hours = [];
    for (let hr = 8; hr <= 21; hr++) hours.push(hr);
    series = {
      unit: 'hour',
      bars: hours.map((hr) => {
        const at = calls.filter((c) => istHour(c.startedAt) === hr);
        return { label: hourText(hr), booked: at.filter(isBooked).length, other: at.filter((c) => !isBooked(c)).length };
      }),
    };
  } else {
    const bars = [];
    for (let d = 0; d < r.days; d++) {
      const date = bookings.addDays(r.firstDay, d);
      const at = calls.filter((c) => istDay(c.startedAt) === date);
      const label = date === r.lastDay ? 'Today' : r.days <= 7 ? dateText(date, { weekday: 'short' }) : dateText(date, { day: 'numeric' });
      bars.push({ label, booked: at.filter(isBooked).length, other: at.filter((c) => !isBooked(c)).length });
    }
    series = { unit: 'day', bars };
  }

  // Where people drop off.
  const said = calls.filter((c) => c.job || c.problem).length;
  const priced = calls.filter((c) => c.offer || isBooked(c)).length;
  const visited = booked.filter((c) => c.booking && byId.get(c.booking.id) && byId.get(c.booking.id).status === 'done').length;
  const toCome = booked.filter((c) => c.booking && byId.get(c.booking.id) && !['done', 'cancelled'].includes(byId.get(c.booking.id).status)).length;
  const funnel = [
    { label: 'Called', n: calls.length },
    { label: 'Said what’s wrong', n: said },
    { label: 'Heard a price', n: priced },
    { label: 'Booked', n: booked.length },
    { label: 'Mechanic visited', n: visited, note: toCome ? `${toCome} to come` : null },
  ];
  let drop = null;
  for (let i = 1; i < 4; i++) {
    const lost = funnel[i - 1].n - funnel[i].n;
    if (lost > 0 && (!drop || lost > drop.lost)) drop = { at: i, lost };
  }
  if (drop) funnel[drop.at].biggest = drop.lost;

  const count = (list, key) => {
    const m = new Map();
    for (const c of list) {
      const k = key(c);
      if (k) m.set(k, (m.get(k) || 0) + 1);
    }
    return [...m.entries()].map(([label, n]) => ({ label, n })).sort((a, b) => b.n - a.n);
  };
  const languages = count(calls, langOf);
  const hours = [];
  for (let hr = 8; hr <= 21; hr++) hours.push({ hour: hr, label: String(hr % 12 || 12), n: calls.filter((c) => istHour(c.startedAt) === hr).length });
  const topicsAll = count(calls, topicOf);
  const topics = topicsAll.slice(0, 6);
  const rest = sum(topicsAll.slice(6), (t) => t.n);
  if (rest) topics.push({ label: 'Something else', n: rest });

  // A plain-words line under each chart, only when the numbers say something.
  const notes = {};
  if (drop && drop.at === 3 && drop.lost >= 2) {
    notes.funnel = { strong: 'Most people who leave, leave after the price.', text: `${drop.lost} heard a price and didn’t book.` };
  } else if (drop && drop.lost >= 2) {
    notes.funnel = { strong: `The biggest drop is before “${funnel[drop.at].label.toLowerCase()}”.`, text: `${drop.lost} callers left there.` };
  }
  let peak = null;
  for (let i = 0; i < hours.length - 1; i++) {
    const n = hours[i].n + hours[i + 1].n;
    if (n && (!peak || n > peak.n)) peak = { from: hours[i].hour, n };
  }
  if (peak && calls.length >= 5) notes.hours = { strong: `Busiest from ${hourText(peak.from)} to ${hourText(peak.from + 2)}`, text: `: ${peak.n} of the ${calls.length} calls came then.` };
  const waits = count(calls.filter((c) => pickUpSec(c) !== null), langOf).map((l) => {
    const secs = calls.filter((c) => langOf(c) === l.label && pickUpSec(c) !== null).map(pickUpSec);
    return { language: l.label, n: secs.length, sec: avg(secs) };
  });
  const slowest = waits.sort((a, b) => b.sec - a.sec)[0];
  if (slowest && waits.length > 1) {
    const rest = avg(calls.filter((c) => langOf(c) !== slowest.language && pickUpSec(c) !== null).map(pickUpSec));
    const waitText = (sec) => `${Math.floor(Math.round(sec) / 60)}:${String(Math.round(sec) % 60).padStart(2, '0')}`;
    notes.languages = { strong: `${slowest.language} callers waited longest for a person`, text: `: ${waitText(slowest.sec)} on average${rest !== null ? `, against ${waitText(rest)} for the rest` : ''}.` };
  }
  if (topicsAll[0] && calls.length >= 5) notes.topics = { strong: `${topicsAll[0].label} is the most common`, text: `: ${topicsAll[0].n} of the ${calls.length} calls.` };

  const label =
    r.days === 1
      ? `Today, ${dateText(r.lastDay, { weekday: 'long', day: 'numeric', month: 'long' })}`
      : `${dateText(r.firstDay, { weekday: 'long', day: 'numeric', month: 'long' })} to ${dateText(r.lastDay, { weekday: 'long', day: 'numeric', month: 'long' })}`;

  return {
    range,
    label,
    tiles: {
      calls: calls.length,
      callsBefore: prev.length,
      booked: booked.length,
      bookedPct: pct(booked.length, calls.length),
      bookedPctBefore: pct(prevBooked.length, prev.length),
      visitsDone,
      coming,
      sorted: done.filter(byAssistant).length,
      sortedOf: done.length,
      sortedPct: pct(done.filter(byAssistant).length, done.length),
    },
    series,
    funnel,
    languages,
    hours,
    topics,
    notes,
    sample: calls.some((c) => c.sample),
  };
}

/* ---------- AI and cost ---------- */

const STEP_ROWS = [
  { id: 'problem', label: 'What’s wrong', steps: ['problem'] },
  { id: 'car', label: 'Which car', steps: ['car'] },
  { id: 'area', label: 'Where', steps: ['area', 'lastArea', 'city'] },
  { id: 'choose', label: 'Pick a time', steps: ['choose'] },
  { id: 'side', label: 'Questions, off script', sub: '“Is the visit free?”', steps: ['side'] },
  { id: 'remind', label: 'Reminder calls', sub: 'Keep, change or cancel', steps: ['remind', 'remindTime', 'remindMove', 'remindCancel'] },
  { id: 'handoff', label: 'Needs a person', sub: 'Emergency, complaint', steps: ['handoff'] },
];

function aiCost(now = Date.now()) {
  const start = dayStart(istDay(now));
  const calls = bookings.callsSince(start, start + DAY_MS);
  const price = costs.claudePrice();
  const perCall = calls.map((c) => ({ c, cost: costs.callCost(c.usage) }));
  const spend = {
    claude: sum(perCall, (x) => x.cost.claude),
    speaking: sum(perCall, (x) => x.cost.speaking),
    listening: sum(perCall, (x) => x.cost.listening),
  };
  spend.total = spend.claude + spend.speaking + spend.listening;
  const bookedToday = calls.filter(isBooked).length;
  const status = budget.status();
  const used = Math.max(0, config.dailyAiCallLimit - status.callsLeft);

  const hours = [];
  for (const { c, cost } of perCall) {
    const hr = istHour(c.startedAt);
    let row = hours.find((x) => x.hour === hr);
    if (!row) hours.push((row = { hour: hr, label: hourText(hr), claude: 0, speaking: 0, listening: 0 }));
    row.claude += cost.claude;
    row.speaking += cost.speaking;
    row.listening += cost.listening;
  }
  hours.sort((a, b) => a.hour - b.hour);

  const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (const c of calls) for (const k of Object.keys(tokens)) tokens[k] += (c.usage && c.usage.claude && c.usage.claude[k]) || 0;
  const tokenUsd = {
    input: (tokens.input * price.input) / 1e6,
    cacheRead: (tokens.cacheRead * price.cacheRead) / 1e6,
    cacheWrite: (tokens.cacheWrite * price.cacheWrite) / 1e6,
    output: (tokens.output * price.output) / 1e6,
  };
  const claudeTurns = sum(calls, (c) => (c.usage ? c.usage.claudeTurns : 0));
  const read = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  const turnMs = calls.flatMap((c) => (c.turnLog || []).filter((t) => t.by === 'claude' && t.ms).map((t) => t.ms));
  const spokenLetters = sum(calls, (c) => sum(Object.values((c.usage && c.usage.spoken) || {})));
  const savedLetters = sum(calls, (c) => (c.usage ? c.usage.savedLetters : 0));
  const claudeCalls = calls.filter((c) => c.usage && c.usage.claudeTurns).length;

  const typical = claudeTurns
    ? {
        cacheRead: Math.round(tokens.cacheRead / claudeTurns),
        input: Math.round((tokens.input + tokens.cacheWrite) / claudeTurns),
        output: Math.round(tokens.output / claudeTurns),
        rupees: (spend.claude / claudeTurns),
        sec: avg(turnMs) ? avg(turnMs) / 1000 : null,
        turnsPerCall: claudeCalls ? Math.round(claudeTurns / claudeCalls) : null,
      }
    : null;

  const easy = routingRows(calls).filter((r) => ['car', 'choose'].includes(r.id));
  const easyTurns = sum(easy, (r) => r.claude);
  const easyRupees = sum(easy, (r) => r.rupees);

  return {
    checked: costs.CHECKED,
    usdInr: costs.USD_INR,
    model: { id: config.claudeModel, name: price.name, input: price.input, output: price.output },
    listenModel: config.sttModel,
    tiles: {
      spend: spend.total,
      usd: spend.total / costs.USD_INR,
      perCall: calls.length ? spend.total / calls.length : null,
      calls: calls.length,
      reminders: calls.filter((c) => !inbound(c)).length,
      perBooking: bookedToday ? spend.total / bookedToday : null,
      booked: bookedToday,
      used,
      limit: config.dailyAiCallLimit,
    },
    spend,
    hours,
    tokens,
    tokenUsd,
    claudeTurns,
    cachedShare: read ? pct(tokens.cacheRead, read) : null,
    cacheSaved: ((tokens.cacheRead * (price.input - price.cacheRead)) / 1e6) * costs.USD_INR,
    typical,
    letters: { spoken: spokenLetters, saved: savedLetters, savedPct: pct(savedLetters, spokenLetters + savedLetters) },
    tryLines: [
      tokenUsd.output && sum(Object.values(tokenUsd)) && {
        title: 'Ask for a shorter reply',
        text: `Output is ${pct(tokenUsd.output, sum(Object.values(tokenUsd)))}% of what Claude costs today.`,
      },
      spokenLetters + savedLetters && {
        title: 'Save more voice lines',
        text: `${pct(savedLetters, spokenLetters + savedLetters)}% of spoken letters came from saved audio. Greetings and time slots could too.`,
      },
      easyTurns && {
        title: 'Try a smaller model on easy steps',
        text: `Picking a time and naming the car: ${easyTurns} Claude turns, ₹${easyRupees.toFixed(0)} today. See Models and routing.`,
      },
    ].filter(Boolean),
    prices: {
      listenPerHour: costs.SARVAM.listenPerHour,
      speak: costs.SARVAM.speakPer1000,
    },
    sample: calls.some((c) => c.sample),
  };
}

/** Who answered each step today: the rules, Claude, or the rules as Claude's backup. */
function routingRows(calls) {
  const price = costs.claudePrice();
  const turns = calls.flatMap((c) => c.turnLog || []);
  const handed = calls.filter((c) => c.handedAt);
  return STEP_ROWS.map((row) => {
    const mine = turns.filter((t) => row.steps.includes(t.step));
    const claude = mine.filter((t) => t.by === 'claude');
    const ms = claude.map((t) => t.ms).filter(Boolean);
    const usd = sum(claude, (t) => costs.claudeUsd(t.tokens || {}, price));
    const rules = row.id === 'handoff' ? Math.max(mine.filter((t) => t.by !== 'claude').length, handed.length - claude.length) : mine.filter((t) => t.by !== 'claude').length;
    return { ...row, rules, claude: claude.length, backup: mine.filter((t) => t.by === 'backup').length, sec: avg(ms) ? avg(ms) / 1000 : null, rupees: usd * costs.USD_INR, usd };
  });
}

function routing(now = Date.now()) {
  const start = dayStart(istDay(now));
  const calls = bookings.callsSince(start, start + DAY_MS);
  const rows = routingRows(calls);
  const turns = calls.flatMap((c) => c.turnLog || []);
  const ms = (key) => calls.map((c) => c.usage && c.usage[key]).filter(Boolean);
  const hearMs = avg(ms('hearMs'));
  const speakMs = avg(ms('speakMs'));
  const claudeMs = turns.filter((t) => t.by === 'claude' && t.ms).map((t) => t.ms);
  const understandMs = turns.length ? sum(claudeMs) / turns.length : null; // rules answer in about no time
  const sarvamCalls = calls.filter((c) => c.speech === 'sarvam');
  const browserCalls = config.sarvamEnabled ? calls.filter((c) => c.speech === 'browser').length : null;
  const spoken = sum(calls, (c) => sum(Object.values((c.usage && c.usage.spoken) || {})));
  const saved = sum(calls, (c) => (c.usage ? c.usage.savedLetters : 0));
  const handed = calls.filter((c) => c.handedAt);
  const picks = handed.map(pickUpSec).filter((x) => x !== null);
  const price = costs.claudePrice();
  const easy = rows.filter((r) => ['car', 'choose'].includes(r.id));
  const easyUsd = sum(easy, (r) => r.usd);
  const status = budget.status();

  return {
    lines: turns.length,
    stages: {
      hear: { on: config.sarvamEnabled, model: config.sttModel, lines: sum(sarvamCalls, (c) => (c.transcript || []).filter((t) => t.who === 'caller').length), ms: hearMs, backupUsed: browserCalls },
      understand: { on: config.claudeEnabled, model: price.name, rules: turns.filter((t) => t.by !== 'claude').length, claude: turns.filter((t) => t.by === 'claude').length, backupUsed: turns.filter((t) => t.by === 'backup').length, ms: avg(claudeMs) },
      speak: { on: config.sarvamEnabled, ms: speakMs, savedPct: pct(saved, spoken + saved) },
      handover: { calls: handed.length, pickUp: avg(picks) },
    },
    wait: { hear: hearMs, understand: understandMs, speak: speakMs },
    rows,
    haiku: easy.some((r) => r.claude)
      ? {
          lines: sum(easy, (r) => r.claude),
          rupees: easyUsd * costs.USD_INR,
          haikuRupees: easyUsd * (costs.HAIKU.input / price.input) * costs.USD_INR,
          times: Math.round(price.input / costs.HAIKU.input),
          model: price.name,
          haikuPrice: { input: costs.HAIKU.input, output: costs.HAIKU.output },
        }
      : null,
    services: { voice: status.voice, brain: status.brain, used: Math.max(0, config.dailyAiCallLimit - status.callsLeft), limit: config.dailyAiCallLimit },
    sample: calls.some((c) => c.sample),
  };
}

/* ---------- Team ---------- */

function team(people, calls, now = Date.now()) {
  const start = dayStart(istDay(now));
  const weekAgo = start - 7 * DAY_MS;
  const handedToday = calls.filter((c) => c.handedAt && c.handedAt >= start);
  const lastWeek = bookings.callsSince(weekAgo, start).filter((c) => c.handedAt);
  const waitToday = avg(handedToday.map(pickUpSec).filter((x) => x !== null));
  const waitWeek = avg(lastWeek.map(pickUpSec).filter((x) => x !== null));
  const rows = people.map((p) => {
    const mine = handedToday.filter((c) => c.takenBy && c.takenBy.id === p.id);
    return { ...p, taken: mine.length, pickUp: avg(mine.map(pickUpSec).filter((x) => x !== null)) };
  });
  const callLanguages = ['ta', 'kn', 'hi', 'en', 'te'];
  const covered = callLanguages.map((id) => {
    const speak = people.filter((p) => p.speaks.includes(id));
    const free = speak.filter((p) => p.state === 'free');
    const busy = speak.filter((p) => p.state === 'call');
    return { id, name: staff.LANGUAGE_NAMES[id], free: free.map((p) => p.name), busy: busy.map((p) => p.name), state: free.length ? 'free' : busy.length ? 'busy' : 'none' };
  });
  return {
    tiles: {
      on: people.filter((p) => p.state !== 'off').length,
      of: people.length,
      free: people.filter((p) => p.state === 'free').length,
      call: people.filter((p) => p.state === 'call').length,
      away: people.filter((p) => p.state === 'away').length,
      waitToday,
      waitWeek,
      taken: handedToday.filter((c) => c.takenBy).length,
      handed: handedToday.length,
      uncovered: covered.filter((l) => l.state !== 'free'),
    },
    people: rows,
    covered,
  };
}

module.exports = { today, analytics, aiCost, routing, team, ending, isBooked, pickUpSec };
