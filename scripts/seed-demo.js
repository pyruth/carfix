'use strict';

/**
 * Sample data for showing the service desk: a week of calls, bookings,
 * mechanics at work today and "not serviceable now" callers, in Bengaluru.
 *
 *   npm run seed            add a week of sample data (replaces earlier samples)
 *   npm run seed -- --clear remove the samples only
 *   npm run seed -- --hour=15  fill today as if it were 3 pm (for trying it at night)
 *
 * Every sample record carries `sample: true`, and the desk's numbers pages
 * say "Includes sample data" while any are there. Real calls and bookings
 * are never touched. Uses DATABASE_FILE like the server, so only with
 * Supabase off (with Supabase the server's data lives there, and this refuses).
 */

const config = require('../server/config');
const bookings = require('../server/bookings');
const db = require('../server/db');
const pricing = require('../server/pricing');

const DAY = 24 * 3600 * 1000;
const IST = 5.5 * 3600 * 1000;

// A fixed seed, so the samples are the same every time.
let seed = 20261213;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (list) => list[Math.floor(rand() * list.length)];
const weighted = (pairs) => {
  const total = pairs.reduce((s, [, w]) => s + w, 0);
  let r = rand() * total;
  for (const [v, w] of pairs) if ((r -= w) < 0) return v;
  return pairs[0][0];
};
const between = (a, b) => a + Math.floor(rand() * (b - a + 1));

const NAMES = ['Priya', 'Rahul', 'Kiran', 'Deepa', 'Arjun', 'Divya', 'Anand', 'Kavitha', 'Suresh', 'Lavanya', 'Vikram', 'Nisha', 'Rohit', 'Asha', 'Naveen', 'Usha', 'Tarun', 'Latha', 'Farhan', 'Gowri', 'Karthik', 'Shabana', 'Harsha', 'Manoj', 'Imran', 'Sneha', 'Venkatesh', 'Rekha', 'Prakash', 'Meera', 'Sunil', 'Bhavana', 'Ravi', 'Anitha', 'Mohan', 'Pooja', 'Arvind', 'Shruti', 'Ganesh', 'Swathi'];
const LANGS = [['kn', 34], ['ta', 22], ['hi', 18], ['en', 16], ['te', 10]];
const LANG_NAME = { kn: 'Kannada', ta: 'Tamil', hi: 'Hindi', en: 'English', te: 'Telugu' };
const JOBS = [['BAT-REPL', 20], ['AC-SVC', 16], ['ENG-DIAG', 14], ['BRK-SVC', 12], ['GEN-SVC', 11], ['TYRE-PUNC', 7], ['TYRE-REPL', 4], ['START-DIAG', 6], ['COOL-DIAG', 4], ['CLUTCH', 3], ['WASH', 3]];
const SAID = {
  'BAT-REPL': ['The car won’t start in the morning', 'Battery is dead, it just clicks'],
  'AC-SVC': ['AC isn’t cooling', 'AC blows warm air and smells'],
  'ENG-DIAG': ['Engine light is on', 'Car keeps switching off at signals'],
  'BRK-SVC': ['Brakes make a noise when pressed', 'Brake pedal feels soft'],
  'GEN-SVC': ['Need a general service', 'Service before a long trip'],
  'TYRE-PUNC': ['Flat tyre at home', 'Puncture in the back tyre'],
  'TYRE-REPL': ['Tyres are worn out'],
  'START-DIAG': ['Car doesn’t start at all', 'Starting problem since yesterday'],
  'COOL-DIAG': ['Temperature needle goes up', 'Car is overheating'],
  CLUTCH: ['Clutch is hard to press', 'Gears are slipping'],
  WASH: ['Want a full car wash'],
};
const OUTCOMES = [['booked', 56], ['quoted', 12], ['not_served', 7], ['handoff', 12], ['abandoned', 13]];
const REASONS = [['caller_asked', 40], ['complaint', 18], ['unsure', 24], ['no_coverage', 8], ['emergency', 10]];
const NOT_SERVED = [['Mysuru', 7], ['Mangaluru', 5], ['Hubballi', 4], ['Madurai', 3], ['Vijayawada', 2], ['Indore', 2]];
const STAFF = [{ id: 'meena', name: 'Meena', speaks: ['ta', 'kn', 'en'] }, { id: 'sanjay', name: 'Sanjay', speaks: ['ta', 'te', 'en'] }, { id: 'anjali', name: 'Anjali', speaks: ['kn', 'hi', 'en'] }, { id: 'fatima', name: 'Fatima', speaks: ['hi', 'en'] }];
// Calls an hour, 8 am to 9 pm: busiest after work.
const HOURS = [[8, 2], [9, 5], [10, 7], [11, 8], [12, 6], [13, 5], [14, 5], [15, 6], [16, 7], [17, 10], [18, 11], [19, 7], [20, 4], [21, 2]];

const AREAS = pricing.catalogue.areas.filter((a) => a.city === 'bengaluru');
const CARS = pricing.catalogue.cars.slice(0, 18);

function clear(store) {
  store.exec(`DELETE FROM calls WHERE data LIKE '%"sample":true%'`);
  store.exec(`DELETE FROM bookings WHERE data LIKE '%"sample":true%'`);
  store.exec(`DELETE FROM not_serviceable WHERE data LIKE '%"sample":true%'`);
  store.exec(`DELETE FROM customers WHERE data LIKE '%"sample":true%'`);
}

function usageFor(turns, lang, useClaude = true) {
  const claudeTurns = useClaude ? Math.max(1, Math.round(turns * (0.45 + rand() * 0.25))) : 0;
  const claude = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (let i = 0; i < claudeTurns; i++) {
    claude.cacheRead += between(1800, 2000);
    claude.input += between(520, 760);
    claude.output += between(300, 460);
    if (rand() < 0.06) claude.cacheWrite += 1950;
  }
  const letters = turns * between(70, 110);
  const saved = Math.round(letters * (0.22 + rand() * 0.12));
  const model = lang === 'ta' ? 'bulbul:v3' : 'bulbul:v4-flash';
  return {
    claude,
    claudeTurns,
    ruleTurns: turns - claudeTurns,
    listenSec: Math.round(turns * (4 + rand() * 4) * 10) / 10,
    spoken: { [model]: letters - saved },
    savedLetters: saved,
    hearMs: between(480, 820),
    speakMs: between(380, 640),
  };
}

function turnLogFor(steps, usage) {
  let claudeLeft = usage.claudeTurns;
  const per = (k) => Math.round(usage.claude[k] / Math.max(1, usage.claudeTurns));
  return steps.map((step) => {
    const claudeLikely = step === 'problem' || step === 'side' || (step !== 'handoff' && step !== 'remind' && rand() < 0.45);
    const by = claudeLeft > 0 && claudeLikely ? 'claude' : 'rules';
    if (by === 'claude') claudeLeft -= 1;
    const ms = by === 'claude' ? (step === 'problem' ? between(1900, 2700) : step === 'side' ? between(1700, 2300) : between(800, 1500)) : null;
    return { step, by, ms, tokens: by === 'claude' ? { input: per('input'), cacheRead: per('cacheRead'), cacheWrite: 0, output: per('output') } : null };
  });
}

function main() {
  // With Supabase the server's data lives there, not in DATABASE_FILE: writing here would
  // change nothing the server shows. Seeding the live project is left to a deliberate choice.
  if (config.supabaseEnabled) {
    console.error('Supabase is configured, so the server reads its data from Supabase and these samples would not show. Run this with Supabase off (SUPABASE_SECRET_KEY= npm run seed) against a local DATABASE_FILE.');
    process.exit(1);
  }
  const store = db.open(config.databaseFile);
  bookings.useDatabase(config.databaseFile);
  clear(store);
  if (process.argv.includes('--clear')) {
    console.log('Removed the sample data.');
    return;
  }

  const now = Date.now();
  const todayIst = new Date(now + IST).toISOString().slice(0, 10);
  // --hour=15 fills today as if it were 3 pm (for trying the desk at night).
  const hourArg = process.argv.find((a) => a.startsWith('--hour='));
  const nowHour = hourArg ? Number(hourArg.slice(7)) : new Date(now + IST).getUTCHours();
  const cutoff = hourArg ? Date.parse(`${todayIst}T${String(nowHour).padStart(2, '0')}:00:00+05:30`) : now;
  const customers = new Map();
  const customerFor = (name) => {
    if (customers.has(name)) return customers.get(name);
    const phone = `9${between(100000000, 999999999)}`;
    const r = bookings.signUp({ phone, name, city: 'bengaluru' });
    const c = bookings.getCustomer(r.customer.id);
    c.sample = true;
    store.prepare('UPDATE customers SET data = ? WHERE id = ?').run(JSON.stringify(c), c.id);
    customers.set(name, r.customer);
    return r.customer;
  };

  let callCount = 0;
  let bookingCount = 0;
  const callsPerDay = [19, 21, 18, 22, 25, 27, 24];
  for (let d = 6; d >= 0; d--) {
    const date = bookings.addDays(todayIst, -d);
    const target = d === 0 ? Math.round((callsPerDay[6] * Math.max(0, Math.min(14, nowHour - 7))) / 14) : callsPerDay[6 - d];
    for (let i = 0; i < target; i++) {
      let hour = weighted(HOURS);
      if (d === 0 && hour >= nowHour) hour = between(8, Math.max(8, nowHour - 1));
      const startedAt = Date.parse(`${date}T${String(hour).padStart(2, '0')}:${String(between(0, 59)).padStart(2, '0')}:00+05:30`);
      if (startedAt > cutoff - 5 * 60000) continue;
      const lang = weighted(LANGS);
      const code = weighted(JOBS);
      const area = pick(AREAS);
      const car = pick(CARS);
      const name = rand() < 0.15 ? null : pick(NAMES);
      const outcome = weighted(OUTCOMES);
      const customer = name ? customerFor(name) : null;
      const said = pick(SAID[code] || ['Something is wrong with the car']);
      const jobName = pricing.jobName(code, 'en');
      const est = bookings.estimate({ codes: [code], segment: car.segment, city: 'bengaluru' });
      const steps = ['problem', 'car', 'area'];
      if (outcome !== 'abandoned' && outcome !== 'not_served') steps.push('choose');
      if (rand() < 0.25) steps.splice(2, 0, 'side');
      if (outcome === 'handoff') steps.push('handoff');
      const usage = usageFor(steps.length, lang);
      const durationSec = between(50, 170);
      const view = {
        callId: `sample-${date}-${i}`,
        kind: 'booking',
        reminderFor: null,
        outcome: null,
        customer: customer ? { id: customer.id, name: customer.name, phone: customer.phone } : null,
        startedAt,
        endedAt: startedAt + durationSec * 1000,
        durationSec,
        status: outcome,
        step: outcome === 'handoff' ? 'handoff' : 'done',
        handoffReason: null,
        handoffNote: null,
        agentJoinedAt: null,
        language: LANG_NAME[lang],
        languageId: lang,
        languagesHeard: [],
        understoodBy: 'claude',
        brain: 'claude',
        speech: 'sarvam',
        claudeMs: between(1200, 2300),
        problem: said,
        summary: said,
        followUps: 0,
        job: { code, codes: [code], name: jobName, kind: pricing.getJob(code).kind, where: pricing.getJob(code).where },
        jobCandidates: [],
        confidence: 'high',
        car: { name: car.name, segment: car.segment, known: true },
        area: outcome === 'not_served' ? { name: weighted(NOT_SERVED), zone: null, city: null, known: false } : { name: area.name, zone: area.zone, city: 'Bengaluru', known: true },
        offer: ['booked', 'quoted', 'handoff'].includes(outcome) && est ? { low: est.low, high: est.high, visitFee: est.visitFee, kind: est.kind, where: est.where, slot: null } : null,
        booking: null,
        turns: steps.length,
        transcript: [
          { who: 'assistant', text: 'Hello, this is CarFix. What’s wrong with the car?' },
          { who: 'caller', text: said },
        ],
        handedAt: null,
        takenBy: null,
        passedTo: null,
        desk: null,
        model: config.claudeModel,
        usage,
        turnLog: turnLogFor(steps, usage),
        sample: true,
      };

      if (outcome === 'not_served') {
        const item = { id: `sample-ns-${date}-${i}`, source: 'call', customerId: customer ? customer.id : null, callId: view.callId, phone: customer ? customer.phone : `9${between(100000000, 999999999)}`, name: customer ? customer.name : null, city: view.area.name, area: null, problem: said, lang, at: startedAt, sample: true };
        store.prepare('INSERT INTO not_serviceable (data, created_at) VALUES (?, ?)').run(JSON.stringify(item), startedAt);
      }

      let book = outcome === 'booked';
      if (outcome === 'handoff') {
        view.handoffReason = weighted(REASONS);
        view.handedAt = view.endedAt;
        const fits = STAFF.filter((s) => s.speaks.includes(lang));
        const who = pick(fits.length ? fits : STAFF);
        const pickUp = between(12, view.handoffReason === 'emergency' ? 40 : 150);
        view.takenBy = { id: who.id, name: who.name, at: view.handedAt + pickUp * 1000 };
        view.agentJoinedAt = view.takenBy.at;
        if (view.handoffReason !== 'emergency' && view.handoffReason !== 'complaint' && rand() < 0.6) book = true;
        else view.desk = { outcome: pick(['no_booking', 'no_answer', 'duplicate']), note: null, by: who.name, at: view.takenBy.at + 180000 };
      }

      if (book && customer) {
        bookings.setClock(() => new Date(view.endedAt));
        const slot = bookings.findSlot({ city: 'bengaluru', area: { name: area.name, zone: area.zone }, at: new Date(view.endedAt) });
        const result = slot
          ? bookings.createBooking({
              source: outcome === 'handoff' ? 'desk' : 'call',
              by: view.takenBy ? view.takenBy.name : undefined,
              callId: view.callId,
              lang,
              customer: { id: customer.id },
              problem: said,
              summary: said,
              transcript: view.transcript,
              codes: [code],
              car: { name: car.name, segment: car.segment },
              city: 'bengaluru',
              area: { name: area.name, zone: area.zone },
              slot,
            })
          : {};
        bookings.setClock(() => new Date());
        if (result.booking) {
          const b = result.booking;
          b.sample = true;
          b.createdAt = view.endedAt;
          b.acceptedAt = view.endedAt + between(60, 600) * 1000;
          b.history = b.history.map((x) => ({ ...x, at: view.endedAt }));
          if (rand() < 0.85) b.spot = { address: `${between(2, 480)}, ${pick(['1st', '2nd', '4th', '6th', '9th'])} Cross, ${area.name}`, landmark: null, lat: null, lng: null, via: 'app', at: view.endedAt + 60000 };
          const start = Date.parse(`${b.slot.date}T${String(b.slot.startHour).padStart(2, '0')}:00:00+05:30`);
          const middle = Math.round((b.estimate.low + b.estimate.high) / 2 / 50) * 50;
          if (start + 2 * 3600 * 1000 < now) {
            b.status = rand() < 0.93 ? 'done' : 'cancelled';
            if (b.status === 'done') b.finalQuote = { items: [{ label: 'Parts and labour', amount: middle }], total: middle, status: 'approved', sentAt: start + 3600000, decidedAt: start + 3700000 };
          } else if (start < now) {
            const st = pick(['on_the_way', 'arrived', 'quoted', 'approved']);
            b.status = st;
            b.times = { on_the_way: start - 1800000, arrived: st === 'on_the_way' ? undefined : start + 600000 };
            if (st === 'quoted' || st === 'approved') b.finalQuote = { items: [{ label: 'Parts and labour', amount: middle }], total: middle, status: st === 'approved' ? 'approved' : 'pending', sentAt: now - 18 * 60000, decidedAt: st === 'approved' ? now - 10 * 60000 : null };
          }
          store
            .prepare('UPDATE bookings SET status = ?, data = ?, created_at = ? WHERE id = ?')
            .run(b.status, JSON.stringify(b), b.createdAt, b.id);
          const m = bookings.getMechanic(b.mechanicId);
          view.booking = { id: b.id, mechanic: m.firstName, years: m.years, slot: bookings.slotLabel('en', b.slot), by: view.takenBy ? view.takenBy.name : undefined };
          if (outcome === 'handoff') view.desk = { outcome: 'booked', note: null, by: view.takenBy.name, at: view.takenBy.at + 200000 };
          bookingCount += 1;
        } else if (outcome === 'booked') {
          view.status = 'quoted';
        } else if (outcome === 'handoff') {
          view.desk = { outcome: 'no_booking', note: null, by: view.takenBy.name, at: view.takenBy.at + 180000 };
        }
      } else if (outcome === 'booked') {
        view.status = 'quoted';
      } else if (outcome === 'handoff' && !view.desk) {
        view.desk = { outcome: 'no_booking', note: null, by: view.takenBy.name, at: view.takenBy.at + 180000 };
      }

      store
        .prepare('INSERT INTO calls (id, customer_id, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, status = excluded.status')
        .run(view.callId, customer ? customer.id : null, view.status, JSON.stringify(view), startedAt, view.endedAt);
      callCount += 1;
    }
  }
  console.log(`Added ${callCount} sample calls and ${bookingCount} bookings over 7 days. Remove them with: npm run seed -- --clear`);
}

main();
