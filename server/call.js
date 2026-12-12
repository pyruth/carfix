'use strict';

/**
 * The call: a small state machine from "what is wrong with the car" to a
 * booked visit, in one conversation.
 *
 *   problem (+ up to 2 follow-up questions) -> car -> area -> choose -> booked
 *
 * At "choose" the caller hears a price range and the earliest time a mechanic
 * near the car is free, and says yes, asks for another time, or says no. The
 * booking then shows on the caller's phone, where they add the exact spot.
 * Garage names are never said. A city we do not serve yet is told so and
 * saved to the "not serviceable now" list.
 *
 * At any point the call can go to a person ("handoff"): an emergency, a
 * complaint, the caller asking for someone, or the assistant failing to
 * understand. The team then sees everything collected so far.
 *
 * A reminder call (kind 'reminder') is a short call about one booking:
 * keep it, change the time, or cancel.
 */

const crypto = require('node:crypto');
const config = require('./config');
const pricing = require('./pricing');
const rules = require('./rules');
const brain = require('./brain');
const { say, getLanguage, LANGUAGE_IDS } = require('./phrases');
const { LANGUAGE_NAMES } = require('./staff');
const staffLanguage = (id) => LANGUAGE_NAMES[id] || getLanguage(id).name;
const { splitSentences } = require('./speech');
const budget = require('./budget');
const bookings = require('./bookings');

const MAX_MISSES = 2; // failed attempts at one question before a person takes over
const MAX_SILENCES = 3;
const MAX_FOLLOW_UPS = 2;
const MAX_TURNS = config.maxTurns; // a public demo call cannot run on and on
const MAX_LISTEN_SEC = config.maxListenSec; // Sarvam listening per call; then the browser's own voice
const ACTIVE_TTL_MS = 30 * 60 * 1000;
const KEEP_MS = 12 * 60 * 60 * 1000;
const MAX_CALLS = 1000;

const calls = new Map();
let clock = () => new Date();

/* ---------- calls ---------- */

function sweep(now = Date.now()) {
  for (const [id, c] of calls) {
    if (c.status === 'in_progress' && now - c.updatedAt > ACTIVE_TTL_MS) end(c, 'abandoned');
    if (now - c.createdAt > KEEP_MS) calls.delete(id);
  }
  while (calls.size > MAX_CALLS) calls.delete(calls.keys().next().value);
}
setInterval(sweep, 60 * 1000).unref();

function createCall({ lang, deskId, visitor, customer = null, kind = 'booking' }) {
  sweep();
  // Paid AI only within today's limit and while credit lasts (see budget.js).
  const sarvamOk = budget.sarvamAvailable();
  const claudeOk = budget.claudeAvailable();
  const refused = sarvamOk || claudeOk ? budget.takeCall(visitor) : 'off';
  const paid = !refused;
  const language = LANGUAGE_IDS.includes(lang) ? lang : 'en';
  const now = Date.now();
  const call = {
    id: crypto.randomUUID(),
    kind, // booking | reminder
    deskId: typeof deskId === 'string' ? deskId.slice(0, 64) : '',
    // Who is calling: the app knows the number (as a phone line would). Null without one.
    customer: customer ? { id: customer.id, name: customer.name || null, phone: customer.phone || null, city: customer.city || null, lastArea: customer.lastArea || null } : null,
    askedLastArea: false,
    reminderFor: null, // the booking a reminder call is about
    outcome: null, // how a reminder call ended: kept | moved | cancelled | none
    lang: language,
    languagesHeard: [],
    useClaude: claudeOk && paid,
    useSarvam: sarvamOk && paid,
    // Why this call uses the browser voice although Sarvam is set up, so the caller can be told.
    voiceNotice: !config.sarvamEnabled ? null : !sarvamOk ? 'credits_used' : refused || null,
    listenedSec: 0,
    status: 'in_progress', // in_progress | booked | quoted | not_served | handoff | abandoned | done (reminder)
    step: 'problem', // problem | car | area | lastArea | city | choose | remind… | done | handoff
    handoffReason: null,
    handoffNote: null,
    createdAt: now,
    updatedAt: now,
    endedAt: null,
    turns: 0,
    misses: 0,
    silences: 0,
    followUps: 0,
    carAsks: 0,
    areaAsks: 0,
    noCount: 0,
    transcript: [],
    replies: [],
    problemText: '',
    problemSummary: null,
    jobCodes: [],
    job: null,
    jobs: [], // every problem to fix in this visit; job is the first
    offTopic: 0,
    frustrated: 0,
    prefix: '',
    confidence: null,
    causes: null,
    car: null,
    area: null,
    offer: null, // { low, high, visitFee, kind, where, codes, slot }: what the caller was offered
    booking: null,
    understoodBy: null,
    claudeMs: [],
    claudeTokens: {}, // input, cacheRead, cacheWrite, output: what this call cost in Claude
    lastQuestion: '',
    // What each turn needed, for the desk's cost and routing pages: { step, by, ms }.
    turnLog: [],
    spoken: {}, // letters sent to Sarvam to speak, by voice model
    savedLetters: 0, // letters spoken from saved audio, at no cost
    hearMs: [],
    speakMs: [],
    // After a handover: who has it, and how it ended.
    handedAt: null,
    takenBy: null, // { id, name }
    passedTo: null, // { id, name, by, at }
    desk: null, // { outcome, note, by, at }
  };
  calls.set(call.id, call);
  return call;
}

const getCall = (id) => calls.get(String(id || '')) || null;

function end(call, status) {
  call.status = status;
  if (status !== 'handoff') call.step = 'done';
  call.endedAt = Date.now();
}

/* ---------- what the caller and the team see ---------- */

const rupees = (n) => new Intl.NumberFormat('en-IN').format(n);

/** A visit window as the screens show it: "today, 3 to 5 pm". */
const slotEn = (slot) => (slot ? bookings.slotLabel('en', slot, clock()) : null);

function deskView(call) {
  const o = call.offer;
  const now = call.endedAt || Date.now();
  return {
    callId: call.id,
    kind: call.kind,
    reminderFor: call.reminderFor,
    outcome: call.outcome,
    customer: call.customer && { id: call.customer.id, name: call.customer.name, phone: call.customer.phone },
    startedAt: call.createdAt,
    endedAt: call.endedAt,
    durationSec: Math.round((now - call.createdAt) / 1000),
    status: call.status,
    step: call.step,
    handoffReason: call.handoffReason,
    handoffNote: call.handoffNote,
    agentJoinedAt: call.agentJoinedAt || null,
    // The desk is in English: "Kannada", not "ಕನ್ನಡ".
    language: staffLanguage(call.lang),
    languageId: call.lang,
    areaSaid: call.area && call.area.known !== false ? null : call.areaSaid || null,
    languagesHeard: call.languagesHeard.map(staffLanguage),
    understoodBy: call.understoodBy,
    brain: call.useClaude ? 'claude' : 'rules',
    speech: call.useSarvam ? 'sarvam' : 'browser',
    claudeMs: call.claudeMs.length ? Math.round(call.claudeMs.reduce((a, b) => a + b, 0) / call.claudeMs.length) : null,
    problem: call.problemText || null,
    summary: call.problemSummary,
    followUps: call.followUps,
    job: call.job
      ? {
          code: call.job,
          codes: call.jobs.length ? call.jobs : [call.job],
          name: jobsName(call, 'en'),
          kind: o && o.kind ? o.kind : pricing.getJob(call.job).kind,
          where: o && o.where ? o.where : pricing.getJob(call.job).where,
        }
      : null,
    jobCandidates: call.jobCodes.map((code) => ({ code, name: pricing.jobName(code, 'en') })),
    confidence: call.confidence,
    car: call.car && { name: call.car.name, segment: call.car.segment, known: call.car.known },
    area: call.area && {
      name: call.area.name,
      zone: call.area.zone,
      city: call.area.city && call.area.city !== NO_CITY ? pricing.cityName(call.area.city) : null,
      known: call.area.known,
    },
    offer: o && o.low !== undefined
      ? { low: o.low, high: o.high, visitFee: o.visitFee, kind: o.kind, where: o.where, slot: slotEn(o.slot) }
      : null,
    booking: call.booking,
    turns: call.turns,
    transcript: call.transcript.map((t) => ({ who: t.who, text: t.text })),
    handedAt: call.handedAt,
    takenBy: call.takenBy,
    passedTo: call.passedTo,
    desk: call.desk,
    model: call.useClaude ? config.claudeModel : null,
    usage: {
      claude: call.claudeTokens,
      claudeTurns: call.turnLog.filter((t) => t.by === 'claude').length,
      ruleTurns: call.turnLog.filter((t) => t.by !== 'claude').length,
      listenSec: Math.round(call.listenedSec * 10) / 10,
      spoken: call.spoken,
      savedLetters: call.savedLetters,
      hearMs: average(call.hearMs),
      speakMs: average(call.speakMs),
    },
    turnLog: call.turnLog,
  };
}

const average = (list) => (list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : null);

function payload(call, text, extra = {}) {
  call.updatedAt = Date.now();
  let replyN = null;
  if (text) {
    call.transcript.push({ who: 'assistant', text, at: Date.now() });
    replyN = call.replies.length ? call.replies[call.replies.length - 1].n + 1 : 1;
    call.replies.push({ n: replyN, text, lang: call.lang });
    if (call.replies.length > 50) call.replies.shift();
  }
  return {
    callId: call.id,
    lang: call.lang,
    locale: getLanguage(call.lang).locale,
    say: text,
    replyN,
    speechParts: text && call.useSarvam ? splitSentences(text).length : 0,
    speech: call.useSarvam ? 'sarvam' : 'browser',
    voiceNotice: call.useSarvam ? null : call.voiceNotice,
    ended: call.status !== 'in_progress',
    agent: deskView(call),
    ...extra,
  };
}

/** Ask a question and remember it, so "say that again" can replay it. */
function ask(call, text, extra) {
  call.lastQuestion = text;
  const said = call.prefix ? `${call.prefix} ${text}` : text;
  call.prefix = '';
  return payload(call, said, extra);
}

/** All the problems in this visit, in the caller's language: "AC service and brake service". */
function jobsName(call, lang = call.lang) {
  const codes = call.jobs.length ? call.jobs : call.job ? [call.job] : [];
  return codes.map((c) => pricing.jobName(c, lang)).join(say(lang, 'and'));
}

/* ---------- moves ---------- */

const HANDOFF_PHRASE = {
  emergency: 'handoffEmergency',
  caller_asked: 'handoffHuman',
  complaint: 'handoffComplaint',
  unsure: 'handoffUnsure',
  no_coverage: 'handoffNoCoverage',
  turn_limit: 'handoffUnsure',
  off_topic: 'handoffOffTopic',
  frustrated: 'handoffFrustrated',
};

const ENGLISH_NAMES = { en: 'English', hi: 'Hindi', kn: 'Kannada', ta: 'Tamil', te: 'Telugu' };

function handoff(call, reason, note) {
  call.status = 'handoff';
  call.step = 'handoff';
  call.handoffReason = reason;
  call.endedAt = Date.now();
  call.handedAt = call.endedAt;
  call.turnKind = 'handoff';
  const lastWords = call.problemText || call.transcript.filter((t) => t.who === 'caller').map((t) => t.text).pop() || '';
  call.handoffNote =
    note ||
    [
      lastWords && `Caller said: "${lastWords.slice(0, 200)}".`,
      call.job && `Likely job: ${jobsName(call, 'en')}.`,
      call.car && !call.car.missing && `Car: ${call.car.name}.`,
      call.area && !call.area.missing && `Area: ${call.area.name}.`,
      `Speaks ${ENGLISH_NAMES[call.lang] || call.lang}.`,
    ]
      .filter(Boolean)
      .join(' ');
  return payload(call, say(call.lang, HANDOFF_PHRASE[reason], { brand: config.brand }));
}

/** Count a failed attempt; after MAX_MISSES a person takes over. */
function missOrAsk(call, key, values = {}) {
  call.misses += 1;
  if (call.misses >= MAX_MISSES) return handoff(call, 'unsure');
  return ask(call, say(call.lang, key, { brand: config.brand, ...values }));
}

function acceptJob(call, codes, u) {
  // "The AC is not cooling and the brakes squeak": both go into one visit.
  const jobs = u.problems && u.problems.length > 1 ? u.problems.slice(0, MAX_JOBS) : [codes[0]];
  const code = jobs[0];
  call.jobCodes = jobs.length > 1 ? jobs : codes;
  call.job = code;
  call.jobs = jobs;
  call.confidence = u.confidence;
  call.misses = 0;
  const inspect = jobs.find((c) => pricing.getJob(c).kind === 'inspect');
  if (inspect) call.causes = u.likelyCauses || pricing.jobCauses(inspect, call.lang) || null;
  return continueAfterProblem(call);
}

/** After the problem is known, ask only for what is still missing. */
function continueAfterProblem(call) {
  const { lang } = call;
  const job = jobsName(call);
  if (!call.car) {
    call.step = 'car';
    return ask(call, say(lang, 'askCar', { job }));
  }
  if (!call.area) return askWhere(call, say(lang, 'askAreaBoth', { job, car: pricing.spokenCar(call.car, lang) }));
  return giveQuote(call);
}

/**
 * Where is the car? A caller we know is first asked about the place from
 * last time ("Is the car at Anna Nagar again?"); anyone else gets `question`.
 */
function askWhere(call, question) {
  const last = call.customer && call.customer.lastArea;
  if (last && last.name && !call.askedLastArea) {
    call.askedLastArea = true;
    call.step = 'lastArea';
    return ask(call, say(call.lang, 'askLastArea', { area: pricing.spokenArea(last, call.lang) }));
  }
  call.step = 'area';
  return ask(call, question);
}

const label = (call, slot) => bookings.slotLabel(call.lang, slot, clock());

/** "A mechanic can come today, 3 to 5 pm. Shall I book it?" */
function offerLine(call) {
  const key = call.offer.where === 'workshop' ? 'offerPickup' : 'offer';
  return say(call.lang, key, { slot: label(call, call.offer.slot) });
}

/** We are not in this city yet: say so, and save the caller for when we are. */
function notServed(call) {
  const lastWords = call.transcript.filter((t) => t.who === 'caller').map((t) => t.text).pop() || '';
  bookings.addNotServiceable({
    source: 'call',
    callId: call.id,
    customerId: call.customer && call.customer.id,
    phone: call.customer && call.customer.phone,
    name: call.customer && call.customer.name,
    city: call.area && !call.area.missing ? call.area.name : lastWords,
    problem: call.problemSummary || call.problemText,
    lang: call.lang,
  });
  end(call, 'not_served');
  return payload(call, say(call.lang, 'notServed', { brand: config.brand }));
}

/**
 * The price range, then the earliest time a mechanic near the car is free.
 * Prices come from the catalogue and times from the bookings side, never from the AI.
 */
function giveQuote(call) {
  const { lang } = call;
  if (call.area.city === undefined || call.area.city === null) {
    // The area's own city, else the city the caller signed up with.
    call.area.city = cityIn(call.area.missing ? '' : call.area.name) || (call.customer && call.customer.city) || null;
  }
  if (call.area.city === NO_CITY) return notServed(call);
  if (!call.area.city) {
    // Garages are local, so the city must be known. Ask once.
    if (call.cityAsked) return notServed(call);
    call.cityAsked = true;
    call.step = 'city';
    call.misses = 0;
    return ask(call, say(lang, 'askCity'));
  }
  const codes = call.jobs.length ? call.jobs : [call.job];
  const est = bookings.estimate({ codes, segment: call.car.segment, city: call.area.city });
  const area = call.area.missing ? null : call.area;
  // A new search, unless the caller already asked for a time: keep that wish.
  const slot = bookings.findSlot({ city: call.area.city, area });
  if (!est || !slot) return handoff(call, 'no_coverage');
  call.offer = { ...est, codes, slot };
  call.step = 'choose';
  call.misses = 0;
  call.noCount = 0;

  // Spoken: short sentences only. The causes and the details are on the caller's screen.
  const cost =
    est.kind === 'fixed'
      ? say(lang, 'costFixed', { job: jobsName(call), low: est.low, high: est.high })
      : say(lang, 'visitNeeded', { fee: est.visitFee });
  return ask(call, `${cost} ${offerLine(call)}`);
}

function book(call) {
  const o = call.offer;
  const result = bookings.createBooking({
    source: 'call',
    callId: call.id,
    lang: call.lang,
    customer: call.customer ? { id: call.customer.id } : null,
    problem: call.problemText,
    summary: call.problemSummary,
    transcript: call.transcript,
    codes: o.codes,
    car: { name: call.car.missing ? 'Not given' : call.car.name, segment: call.car.segment },
    city: call.area.city,
    area: { name: call.area.missing ? null : call.area.name, zone: call.area.zone || null },
    slot: o.slot,
  });
  if (result.error === 'slot_taken') {
    // Someone else took that time a moment ago: offer the next one.
    if (!result.next) return handoff(call, 'no_coverage');
    o.slot = result.next;
    return ask(call, say(call.lang, 'timeNone', { slot: label(call, o.slot) }));
  }
  if (result.error) return handoff(call, 'unsure');
  const b = result.booking;
  const mechanic = bookings.getMechanic(b.mechanicId);
  call.booking = { id: b.id, mechanic: mechanic.firstName, years: mechanic.years, slot: slotEn(b.slot) };
  if (call.customer) call.customer.lastArea = call.area.missing ? call.customer.lastArea : { name: call.area.name, zone: call.area.zone, city: call.area.city };
  end(call, 'booked');
  const key = o.where === 'workshop' ? 'bookedPickup' : 'booked';
  return payload(call, say(call.lang, key, { id: b.id, mechanic: mechanic.firstName, slot: label(call, b.slot), brand: config.brand }));
}

/* ---------- understanding: rules always, Claude when switched on ---------- */

function resolveCar(fromClaude, fromRules) {
  const claudeCar = fromClaude ? rules.detectCar(rules.normalize(fromClaude), true) : null;
  // Claude hears "a Creta, not a Swift"; a known car from Claude wins over the rules.
  if (claudeCar) return claudeCar;
  if (fromRules) {
    const { unsure, ...car } = fromRules;
    return car;
  }
  if (!fromClaude) return null;
  return { name: fromClaude, segment: pricing.catalogue.defaultSegment, known: false };
}

// Cities where we have no partner garages yet. Naming one hands the call to
// the team instead of quoting garages from another city.
const OTHER_CITY = /\b(nashik|nagpur|ghaziabad|faridabad|madurai|trichy|tiruchi|salem|warangal|vijayawada|vizag|visakhapatnam|surat|vadodara|rajkot|jaipur|lucknow|kanpur|varanasi|agra|patna|ranchi|bhopal|indore|raipur|chandigarh|ludhiana|amritsar|dehradun|trivandrum|thiruvananthapuram|goa|bhubaneswar|guwahati|mysore|mysuru|mangalore|mangaluru|hubli|belgaum|belagavi|nellore|tirupati|guntur|kozhikode|calicut|thrissur|jodhpur|udaipur|meerut|allahabad|prayagraj)\b|लखनऊ|जयपुर|पटना|भोपाल|इंदौर|चंडीगढ़|कानपुर|नागपुर|मदुरै|மதுரை|திருச்சி|சேலம்|திருநெல்வேலி|ಮೈಸೂರು|ಮಂಗಳೂರು|ಹುಬ್ಬಳ್ಳಿ|ಬೆಳಗಾವಿ|విజయవాడ|విశాఖ|వరంగల్|తిరుపతి|గుంటూరు/i;
const NO_CITY = 'other';

/** The city named in some words: one we cover, NO_CITY for one we do not, or null. */
function cityIn(text) {
  const said = String(text || '');
  if (!said) return null;
  return rules.detectCity(rules.normalize(said)) || (OTHER_CITY.test(said) ? NO_CITY : null);
}

function resolveArea(fromClaude, fromRules, text = '', step = '') {
  const city = cityIn(text) || cityIn(fromClaude);
  // An area we know, in the city the caller named (or no city named).
  if (fromRules && (!city || city === fromRules.city)) return fromRules;
  // Claude's "Anna Nagar, Chennai" is the Anna Nagar we know.
  const known = fromClaude ? rules.detectArea(rules.normalize(fromClaude)) : null;
  if (known && (!city || city === known.city)) return known;
  if (city) {
    // "Indira Nagar, Lucknow" is not Bangalore's Indiranagar: keep it as said.
    const said = fromClaude || (step === 'area' ? rules.freeTextAnswer(text) : null);
    return said ? { name: said, zone: null, city, known: false } : null;
  }
  if (!fromClaude) return null;
  return rules.detectArea(rules.normalize(fromClaude)) || { name: fromClaude, zone: null, city: null, known: false };
}

// Steps where the caller answers yes or no, or names a time.
const DECIDING = new Set(['choose', 'lastArea', 'remind', 'remindTime', 'remindMove', 'remindCancel']);

function merge(r, ai, step, text) {
  const decides = DECIDING.has(step);
  return {
    emergency: r.emergency || !!ai?.emergency,
    complaint: r.complaint || !!ai?.complaint,
    wantsHuman: r.wantsHuman || !!ai?.wantsHuman,
    // Claude may copy the problem from earlier into a "say that again" turn, so the rules decide if a problem was said.
    repeat: (r.repeat || !!ai?.repeat) && (step !== 'problem' || !r.jobCodes.length),
    jobCodes: ai?.jobCodes?.length ? ai.jobCodes : r.jobCodes,
    confidence: ai ? ai.confidence : r.confidence,
    followUp: ai?.followUp || null,
    likelyCauses: ai?.likelyCauses || null,
    problemSummary: ai?.problemSummary || null,
    handoffNote: ai?.handoffNote || null,
    car: resolveCar(ai?.car, r.car),
    area: resolveArea(ai?.area, r.area, text, step),
    choice: step === 'choose' ? ai?.choice || r.choice : null,
    // A "no" heard by the rules can never be turned into a booking.
    yesNo: decides ? (r.yesNo === 'no' ? 'no' : ai?.yesNo || r.yesNo) : null,
    change: r.change || ['change_problem', 'change_car', 'change_area'].includes(ai?.intent),
    changeWhat: { change_problem: 'problem', change_car: 'car', change_area: 'area' }[ai?.intent] || r.changeWhat,
    // "Also" / "too" / "bhi" from the rules counts, unless Claude heard a clear replacement.
    addProblem: ai?.intent === 'add_problem' || (r.addProblem && ai?.intent !== 'change_problem'),
    goBack: r.goBack || ai?.intent === 'go_back',
    faq: ai ? (ai.intent === 'question' ? ai.faq : null) || r.faq : r.faq,
    problems: ai ? (ai.problems && ai.problems.length > 1 ? ai.problems : []) : r.problems,
    // Either ear can spot an attempt to drag the call off topic.
    offTopic: r.offTopic || ai?.intent === 'off_topic',
    // Claude can tell "you are useless" from "the AC is useless"; the word list is the backup.
    frustrated: ai ? ai.frustrated === true : r.frustrated,
    attack: r.attack,
    timeDay: decides ? ai?.timeDay ?? r.timeDay : null,
    timePart: decides ? ai?.timePart || r.timePart : null,
    otherTime: decides && (r.otherTime || ai?.intent === 'other_time'),
  };
}

/** Follow the caller's language, but not on one-word English answers like "Swift". */
// Which language's script a line is written in; null for English letters.
const SCRIPTS = { hi: /[\u0900-\u097F]/, ta: /[\u0B80-\u0BFF]/, te: /[\u0C00-\u0C7F]/, kn: /[\u0C80-\u0CFF]/ };
const scriptOf = (text) => Object.keys(SCRIPTS).find((id) => SCRIPTS[id].test(text)) || null;
const SWITCH_MIN_WORDS = 4;

/**
 * Follow the caller into another language, but only on clear evidence.
 * Short answers near the end of a call ("ஆமா", "சரி", "two") are often
 * detected as the wrong language, so they never switch the call: the caller
 * must say a real sentence in the new language, written in its own script
 * (or English letters for English and Hinglish).
 */
function followLanguage(call, detected, text) {
  if (!detected || !LANGUAGE_IDS.includes(detected)) return;
  if (detected === call.lang) return;
  const script = scriptOf(text);
  if (script === call.lang) return; // words in the call's own script are that language
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  if (words < SWITCH_MIN_WORDS) return;
  const scriptFits = detected === 'en' ? !script : script === detected || (detected === 'hi' && !script);
  if (!scriptFits) return;
  if (!call.languagesHeard.includes(detected)) call.languagesHeard.push(detected);
  call.lang = detected;
}

/**
 * The rules are enough when they are sure: a car or area they recognise, a
 * clear yes, no or garage choice, or danger. That saves about 3 seconds a turn.
 * Describing the problem always goes to Claude.
 */
function needsClaude(step, r) {
  if (r.emergency || r.complaint || r.wantsHuman) return false;
  if (step === 'car') return !r.car || Boolean(r.car.unsure);
  if (step === 'area') return !r.area;
  if (step === 'lastArea') return !(r.yesNo || r.area);
  if (step === 'city') return false; // the city list answers this
  if (step === 'choose') return !(r.yesNo || r.timeDay !== null || r.timePart || r.otherTime);
  if (step.startsWith('remind')) return false; // a reminder is keep, change or cancel: fixed words only
  return true;
}

/* ---------- one turn ---------- */

/**
 * Handle one thing the caller said. Empty text means we heard nothing.
 * `heardLang` is the language speech recognition detected, if any.
 * Returns null if the call id is unknown.
 */
/* ---------- turns that are not a plain answer ---------- */

const FAQ_PHRASE = { fee: 'faqFee', visit: 'faqVisit', final: 'faqFinal', time: 'faqTime', pickup: 'faqPickup', pay: 'faqPay', garages: 'faqGarages', about: 'faqAbout' };
const MAX_OFF_TOPIC = 2;
const MAX_FRUSTRATED = 2;
const MAX_JOBS = 3;

/** Say something, then the question we were waiting on, without losing our place. */
function sayThenAgain(call, text) {
  // At the quotes, a short "Shall I book X?" rather than reading every price again.
  const again = call.step === 'choose' && call.offer ? offerLine(call) : call.lastQuestion;
  return payload(call, [text, again].filter(Boolean).join(' '));
}

/** Clear what depends on the problem, so a new one starts clean. */
function resetProblem(call) {
  Object.assign(call, { job: null, jobs: [], jobCodes: [], causes: null, offer: null, followUps: 0, problemText: '', problemSummary: null, confidence: null });
  call.step = 'problem';
  call.misses = 0;
}

/**
 * Callers do not move in a straight line. Before the normal step, handle:
 * off-topic talk, questions about the service, changing or adding a problem,
 * changing the car or place, going back, and asking for another visit time.
 * Returns a reply, or null to carry on with the step as usual.
 */
function sideTurn(call, u, text) {
  const { lang } = call;
  const useful = u.jobCodes.length || u.car || u.area || u.yesNo || u.choice;

  // "You are useless": say sorry and carry on; the second time, a person takes over.
  if ((u.frustrated && !useful && !u.attack) || (u.offTopic && (!useful || u.attack)) || (u.faq && !u.yesNo && !u.choice && !(call.step === 'problem' && u.jobCodes.length))) call.turnKind = 'side';
  if (u.frustrated && !useful && !u.attack) {
    call.frustrated += 1;
    if (call.frustrated >= MAX_FRUSTRATED) return handoff(call, 'frustrated');
    return sayThenAgain(call, say(lang, 'sorryFrustrated'));
  }

  // Guardrail: only car repair and this booking. Redirect once, then support.
  if (u.offTopic && (!useful || u.attack)) {
    call.offTopic += 1;
    if (call.offTopic >= MAX_OFF_TOPIC) return handoff(call, 'off_topic');
    return sayThenAgain(call, say(lang, 'offTopic'));
  }

  // A question about how the service works: a fixed, approved answer.
  if (u.faq && !u.yesNo && !u.choice && !(call.step === 'problem' && u.jobCodes.length)) {
    call.misses = 0;
    // Only jobs that need a check first carry the visit fee; a fixed repair has none.
    const key = u.faq === 'fee' && call.offer && !call.offer.visitFee ? 'faqNoFee' : FAQ_PHRASE[u.faq];
    return sayThenAgain(call, say(lang, key, { fee: pricing.catalogue.inspectionFee, brand: config.brand }));
  }

  // Go back one question.
  if (u.goBack && !useful) {
    call.misses = 0;
    if (call.step === 'choose' || call.step === 'city' || call.step === 'lastArea') {
      call.area = null;
      call.offer = null;
      call.step = 'area';
      return ask(call, say(lang, 'askAreaAgain'));
    }
    if (call.step === 'area') {
      call.car = null;
      call.step = 'car';
      return ask(call, say(lang, 'askCarAgain'));
    }
    if (call.step === 'car') {
      resetProblem(call);
      return ask(call, say(lang, 'changeProblem'));
    }
  }

  if (call.step === 'problem' || !call.job) return null;

  // A new or extra problem after we moved on. People remember things late,
  // so another problem is added, unless they say it replaces the first.
  const newCodes = u.jobCodes.filter((c) => !call.jobs.includes(c));
  const replaces = u.changeWhat === 'problem' || (u.change && !u.addProblem && newCodes.length && !u.car && !u.area);
  if (u.changeWhat === 'problem' && !newCodes.length) {
    resetProblem(call);
    return ask(call, say(lang, 'changeProblem'));
  }
  let changed = false;
  if (newCodes.length) {
    // Before the quotes, the next question already names the job(s), so no extra words.
    if (replaces) {
      call.jobs = [newCodes[0]];
      if (call.offer) call.prefix = say(lang, 'updated');
    } else {
      call.jobs = [...call.jobs, newCodes[0]].slice(0, MAX_JOBS);
      if (call.offer) call.prefix = say(lang, 'addedJob', { job: pricing.jobName(newCodes[0], lang) });
    }
    call.job = call.jobs[0];
    call.jobCodes = call.jobs;
    if (call.jobs.some((c) => pricing.getJob(c).kind === 'inspect')) call.causes = call.causes || pricing.jobCauses(call.jobs.find((c) => pricing.getJob(c).kind === 'inspect'), lang) || null;
    changed = true;
  }

  // "Change the car" / "change my location" with no new value yet: ask for it.
  if (u.changeWhat === 'car' && !u.car) {
    call.car = null;
    call.offer = null;
    call.step = 'car';
    call.carAsks = 0;
    return ask(call, say(lang, 'askCarAgain'));
  }
  if (u.changeWhat === 'area' && !u.area) {
    call.area = null;
    call.offer = null;
    call.step = 'area';
    call.areaAsks = 0;
    call.cityAsked = false;
    return ask(call, say(lang, 'askAreaAgain'));
  }

  // Once a price and time are out, a new car, place or problem means a new offer.
  if (call.offer && call.step === 'choose') {
    if (u.car && call.car && u.car.name !== call.car.name) {
      call.car = u.car;
      changed = true;
    }
    if (u.area && call.area && u.area.name !== call.area.name) {
      call.area = u.area;
      call.cityAsked = false;
      changed = true;
    }
    if (changed) {
      if (!call.prefix) call.prefix = say(lang, 'updated');
      return giveQuote(call);
    }

    // Another day or time: the first window a mechanic near the car is free then.
    if (u.timeDay !== null || u.timePart || u.otherTime) {
      const o = call.offer;
      const area = call.area.missing ? null : call.area;
      const later = u.otherTime && u.timeDay === null && !u.timePart;
      const slot = bookings.findSlot({ city: call.area.city, area, day: u.timeDay, part: u.timePart, after: later ? o.slot : null });
      call.misses = 0;
      if (!slot) return ask(call, say(lang, 'timeNone', { slot: label(call, o.slot) }));
      o.slot = slot;
      if (u.yesNo === 'yes') return book(call);
      return ask(call, offerLine(call));
    }
  }
  // A changed or added problem before the quotes: carry on asking for what is missing.
  if (changed) {
    if (u.car) call.car = u.car;
    if (u.area) call.area = u.area;
    return continueAfterProblem(call);
  }
  return null;
}

/** One turn, and a note of which ear understood it (rules or Claude) for the desk. */
async function handleTurn(callId, rawText, heardLang = null) {
  const call = getCall(callId);
  if (!call) return null;
  const step = call.step;
  call.turnBy = null;
  call.turnMs = null;
  call.turnTokens = null;
  call.turnKind = null;
  const result = await understandTurn(call, rawText, heardLang);
  if (call.turnBy) {
    const kind = call.turnKind || (call.kind === 'reminder' ? 'remind' : step);
    call.turnLog.push({ step: kind, by: call.turnBy, ms: call.turnMs, tokens: call.turnTokens });
    if (call.turnLog.length > 60) call.turnLog.shift();
  }
  return result;
}

async function understandTurn(call, rawText, heardLang) {
  if (call.status !== 'in_progress') return payload(call, '');

  const text = String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  call.turns += 1;
  if (call.turns > MAX_TURNS) return handoff(call, 'turn_limit');

  if (!text) {
    call.silences += 1;
    if (call.silences >= MAX_SILENCES) {
      // A silent reminder call never changes the booking and never needs a person.
      if (call.kind === 'reminder') return finishReminder(call, 'none', 'remindKept');
      return handoff(call, 'unsure');
    }
    return payload(call, say(call.lang, 'noInput'));
  }
  call.silences = 0;

  const history = [...call.transcript];
  call.transcript.push({ who: 'caller', text, at: Date.now() });
  if (call.step === 'problem') call.problemText = `${call.problemText} ${text}`.trim().slice(0, 400);

  // The rules know yes, no and times on the steps that ask for them.
  const r = rules.ruleUnderstand(text, DECIDING.has(call.step) ? 'choose' : call.step);
  // Names the desk taught ("Halasuru is in Indiranagar") count as a known area.
  if (!r.area && call.kind !== 'reminder') r.area = bookings.aliasArea(text);
  const wantsAi = call.useClaude && needsClaude(call.step, r);
  const ai = wantsAi
    ? await brain.understand({
        text,
        step: call.step === 'lastArea' ? 'area' : call.step,
        transcript: history,
        known: {
          job: call.job,
          car: call.car && !call.car.missing ? call.car.name : null,
          area: call.area && !call.area.missing ? call.area.name : null,
        },
        followUpsLeft: MAX_FOLLOW_UPS - call.followUps,
      })
    : null;
  if (call.status !== 'in_progress') return payload(call, ''); // hung up while we were thinking
  if (ai) call.understoodBy = 'claude';
  else if (!call.understoodBy) call.understoodBy = 'rules';
  // 'backup': Claude was asked but failed or was too slow, so the rules answered.
  call.turnBy = ai ? 'claude' : wantsAi ? 'backup' : 'rules';
  call.turnMs = ai?.ms || null;
  call.turnTokens = ai?.usage || null;
  if (ai?.ms) call.claudeMs.push(ai.ms);
  if (ai?.usage) for (const [k, v] of Object.entries(ai.usage)) call.claudeTokens[k] = (call.claudeTokens[k] || 0) + v;

  followLanguage(call, ai?.language || heardLang || r.language, text);
  // "Can we talk in English?", "ಕನ್ನಡದಲ್ಲಿ ಮಾತಾಡಿ": the language they ask for, whatever they spoke it in.
  if (r.languageAsked && r.languageAsked !== call.lang && LANGUAGE_IDS.includes(r.languageAsked)) {
    call.lang = r.languageAsked;
    if (!call.languagesHeard.includes(call.lang)) call.languagesHeard.push(call.lang);
  }
  const u = merge(r, ai, call.step, text);

  // Safety exits come before anything else.
  if (u.emergency) return handoff(call, 'emergency', u.handoffNote);
  if (u.complaint) return handoff(call, 'complaint', u.handoffNote);
  if (u.wantsHuman) return handoff(call, 'caller_asked', u.handoffNote);
  if (u.repeat && call.lastQuestion) return payload(call, call.lastQuestion);

  if (call.kind === 'reminder') return reminderTurn(call, u, text);

  const side = sideTurn(call, u, text);
  if (side) return side;

  if (u.problemSummary) call.problemSummary = u.problemSummary;
  if (u.car) call.car = u.car;
  if (u.area) call.area = u.area;

  switch (call.step) {
    case 'problem': {
      const canAsk = call.followUps < MAX_FOLLOW_UPS;
      if (u.followUp && canAsk && u.confidence !== 'high') {
        call.followUps += 1;
        call.misses = 0;
        if (u.jobCodes.length) call.jobCodes = u.jobCodes;
        return ask(call, u.followUp);
      }
      if (u.jobCodes.length) return acceptJob(call, u.jobCodes, u);
      if (call.jobCodes.length) return acceptJob(call, call.jobCodes, u); // the best guess from before the follow-up
      // A real car problem that fits no job: send a mechanic to look.
      if (call.followUps > 0 && call.problemSummary) return acceptJob(call, ['GEN-INSPECT'], u);
      // They gave the car or the place first: keep it and ask for the problem, without counting a miss.
      if (u.car || u.area) return ask(call, say(call.lang, 'askProblemNext'));
      return missOrAsk(call, 'askProblemAgain');
    }

    case 'car': {
      if (!call.car) {
        const free = ai ? null : rules.freeTextAnswer(text);
        if (free) call.car = { name: free, segment: pricing.catalogue.defaultSegment, known: false };
        else if (++call.carAsks < 2) return ask(call, say(call.lang, 'askCarAgain'));
        else call.car = { name: 'Not given', segment: pricing.catalogue.defaultSegment, known: false, missing: true };
      }
      if (call.area) return giveQuote(call);
      if (call.car.missing) return askWhere(call, say(call.lang, 'askAreaAgain'));
      return askWhere(call, say(call.lang, 'askArea', { car: pricing.spokenCar(call.car, call.lang) }));
    }

    case 'lastArea': {
      // A place named now wins; "yes" means the same place as last time.
      if (call.area) return giveQuote(call);
      const last = call.customer && call.customer.lastArea;
      if (u.yesNo === 'yes' && last) {
        call.area = { name: last.name, zone: last.zone || null, city: last.city || null, known: true };
        return giveQuote(call);
      }
      call.step = 'area';
      call.misses = 0;
      return ask(call, say(call.lang, 'askAreaAgain'));
    }

    case 'area': {
      if (!call.area) {
        if (!call.areaSaid) call.areaSaid = String(text || '').slice(0, 120); // the caller's first words for it, for the desk
        const free = ai ? null : rules.freeTextAnswer(text);
        if (free) call.area = { name: free, zone: null, city: cityIn(text), known: false };
        else if (++call.areaAsks < 2) return ask(call, say(call.lang, 'askAreaAgain'));
        else call.area = { name: 'Area not given', zone: null, city: null, known: false, missing: true };
      }
      return giveQuote(call);
    }

    case 'city': {
      // We asked which city; anything we cannot serve goes to the team.
      const city = cityIn(text) || (u.area && u.area.city) || null;
      if (city && city !== NO_CITY) {
        const name = pricing.cityName(city);
        call.area = call.area.missing
          ? { name, zone: null, city, known: false }
          : { ...call.area, name: `${call.area.name}, ${name}`, city };
        return giveQuote(call);
      }
      // A city we do not cover, or one we could not make out: saved for the team.
      call.area = { ...call.area, name: call.area.missing ? text : `${call.area.name}, ${text}` };
      return notServed(call);
    }

    case 'choose': {
      if (u.yesNo === 'yes') return book(call);
      if (u.yesNo === 'no') {
        call.noCount += 1;
        if (call.noCount >= 2) {
          end(call, 'quoted');
          return payload(call, say(call.lang, 'endNoBooking', { brand: config.brand }));
        }
        call.misses = 0;
        return ask(call, say(call.lang, 'notBooked'));
      }
      return missOrAsk(call, 'askChoiceAgain');
    }

    default:
      return payload(call, '');
  }
}

/* ---------- public API ---------- */

/* ---------- the reminder call: keep, change the time, or cancel ---------- */

// Fixed words in each language. A reminder only ever does one of three
// things to a booking, and each is read back before it happens.
const CANCEL_WORDS = /\bcancel|कैंसल|कैन्सल|रद्द|ರದ್ದು|ಕ್ಯಾನ್ಸಲ್|கேன்சல்|ரத்து|క్యాన్సిల్|రద్దు/i;
const CHANGE_WORDS =
  /\b(change|reschedule|another|different|move|shift|postpone|later|badal\w*|dusra|maath\w*|maatr\w*|vera|bere|marchu\w*|verey)\b|बदल|दूसर|ಬದಲ|ಬೇರೆ|மாத்த|மாற்ற|வேற|మార్చ|వేరే/i;
const KEEP_WORDS = /\b(keep|fine|ok|okay|confirm\w*|same|sure|rakho|rakhiye|theek|irali|sari|vachu\w*|unchu\w*|unchandi|sare)\b|रख|ठीक|ಇರಲಿ|ಸರಿ|வச்சு|சரி|ఉంచ|సరే/i;

function finishReminder(call, outcome, key, values = {}) {
  call.outcome = outcome;
  if (outcome === 'kept') bookings.confirm(call.reminderFor, 'customer');
  bookings.reminderOutcome(call.reminderFor, outcome);
  end(call, 'done');
  return payload(call, say(call.lang, key, values));
}

function reminderTurn(call, u, text) {
  const { lang } = call;
  const b = bookings.getBooking(call.reminderFor);
  if (!b || !['booked', 'confirmed'].includes(b.status)) return finishReminder(call, 'none', 'remindCancelled');
  const wantsCancel = CANCEL_WORDS.test(text);
  const hasTime = u.timeDay !== null || Boolean(u.timePart);
  const wantsChange = CHANGE_WORDS.test(text) || u.otherTime;
  const keeps = KEEP_WORDS.test(text) || u.yesNo === 'yes';
  const askCancel = () => {
    call.step = 'remindCancel';
    call.misses = 0;
    return ask(call, say(lang, 'remindCancelSure'));
  };
  const askTime = () => {
    call.step = 'remindTime';
    call.misses = 0;
    return ask(call, say(lang, 'remindAskTime'));
  };
  const offerTime = () => {
    const later = !hasTime && u.otherTime;
    const want = { city: b.city, area: b.area, exceptBookingId: b.id };
    // "Make it evening" about a visit tomorrow means tomorrow evening.
    const day = u.timeDay !== null ? u.timeDay : u.timePart ? bookings.dayOffset(b.slot.date) : null;
    const slot = bookings.findSlot({ ...want, day, part: u.timePart, after: later ? b.slot : null });
    call.step = 'remindMove';
    call.misses = 0;
    if (slot) {
      call.offer = { slot };
      return ask(call, say(lang, 'remindOffer', { slot: label(call, slot) }));
    }
    const earliest = bookings.findSlot(want);
    if (!earliest) return handoff(call, 'no_coverage');
    call.offer = { slot: earliest };
    return ask(call, say(lang, 'remindNone', { slot: label(call, earliest) }));
  };

  switch (call.step) {
    case 'remind':
      if (wantsCancel) return askCancel();
      if (hasTime) return offerTime();
      if (wantsChange) return askTime();
      if (keeps) return finishReminder(call, 'kept', 'remindKept', { slot: label(call, b.slot) });
      return missOrAsk(call, 'remindChoice');

    case 'remindTime':
      if (wantsCancel) return askCancel();
      if (hasTime || u.otherTime) return offerTime();
      if (keeps && !wantsChange) return finishReminder(call, 'kept', 'remindKept', { slot: label(call, b.slot) });
      return missOrAsk(call, 'remindAskTime');

    case 'remindMove': {
      if (wantsCancel) return askCancel();
      if (hasTime) return offerTime();
      if (u.yesNo === 'no' || (wantsChange && !keeps)) return askTime();
      if (u.yesNo === 'yes' || keeps) {
        const moved = bookings.reschedule(b.id, call.offer.slot, 'customer', b.customer.id);
        if (moved.error) return askTime();
        return finishReminder(call, 'moved', 'remindMoved', { slot: label(call, moved.booking.slot) });
      }
      return missOrAsk(call, 'remindOffer', { slot: label(call, call.offer.slot) });
    }

    case 'remindCancel':
      if (u.yesNo === 'yes' || (wantsCancel && u.yesNo !== 'no')) {
        const done = bookings.cancel(b.id, 'customer', b.customer.id);
        if (done.error) return handoff(call, 'unsure');
        return finishReminder(call, 'cancelled', 'remindCancelled');
      }
      if (u.yesNo === 'no' || keeps) {
        call.step = 'remind';
        call.misses = 0;
        return ask(call, say(lang, 'remindChoice'));
      }
      return missOrAsk(call, 'remindCancelSure');

    default:
      return payload(call, '');
  }
}

/**
 * Ring back about a booking: "your visit is tomorrow, 9 to 11 am: keep it,
 * change the time, or cancel?" Only fixed lines are spoken in this call.
 */
function startReminderCall({ booking, visitor, customer } = {}) {
  const call = createCall({ lang: booking.lang, visitor, customer, kind: 'reminder' });
  call.reminderFor = booking.id;
  call.step = 'remind';
  call.problemText = booking.problem || '';
  call.job = booking.jobs[0] ? booking.jobs[0].code : null;
  call.jobs = booking.jobs.map((j) => j.code);
  call.car = { name: booking.car.name, segment: booking.car.segment, known: true };
  call.area = { name: booking.area.name || 'Area not given', zone: booking.area.zone, city: booking.city, known: true };
  return ask(call, say(call.lang, 'remindGreet', { brand: config.brand, slot: label(call, booking.slot) }));
}

/* ---------- public API ---------- */

/** `customer` is who the app knows is calling (as a phone line knows the number), or null. */
function startCall({ lang, deskId, visitor, customer = null } = {}) {
  const call = createCall({ lang, deskId, visitor, customer });
  const key = call.useSarvam ? 'greetAny' : 'greet';
  return ask(call, say(call.lang, key, { brand: config.brand }));
}

function hangUp(callId) {
  const call = getCall(callId);
  if (!call) return null;
  if (call.status === 'in_progress') {
    if (call.kind === 'reminder') {
      call.outcome = 'none';
      bookings.reminderOutcome(call.reminderFor, 'none');
    }
    end(call, call.kind === 'reminder' ? 'done' : 'abandoned');
  }
  return deskView(call);
}

/** Move a call to the browser's voice for the rest of it, and remember why. */
function useBrowserVoice(call, reason) {
  call.useSarvam = false;
  call.voiceNotice = reason;
}

/** The text of one assistant reply, so it can be spoken. */
function replyText(callId, n) {
  const call = getCall(callId);
  if (!call || !call.useSarvam) return null;
  return call.replies.find((r) => r.n === Number(n)) || null;
}

/* ---------- the service desk (one shared desk for the team) ---------- */

/** Calls still in memory: the live ones and today's recent ones. */
function liveCalls() {
  return [...calls.values()].sort((a, b) => b.createdAt - a.createdAt).map(deskView);
}

/**
 * Desk actions on a handed-over call. Each works on the call in memory, or
 * on its saved copy after a restart (the same fields): `rec` is either.
 */
const deskMoves = {
  /** Take it: you ring the caller. One call, one person. */
  take(rec, person) {
    if (rec.status !== 'handoff') return 'This call was not handed over';
    if (rec.desk && rec.desk.outcome) return 'This call is already finished';
    if (rec.takenBy && rec.takenBy.id !== person.id) return `${rec.takenBy.name} has already taken this call`;
    if (!rec.takenBy) rec.takenBy = { id: person.id, name: person.name, at: Date.now() };
    if (!rec.agentJoinedAt) rec.agentJoinedAt = Date.now();
    return null;
  },
  /** Ring a teammate instead. */
  pass(rec, person, to) {
    if (rec.status !== 'handoff' || rec.takenBy || (rec.desk && rec.desk.outcome)) return 'Someone already has this call';
    rec.passedTo = { id: to.id, name: to.name, by: person.name, at: Date.now() };
    return null;
  },
  /** Give it back to the queue, untaken. */
  release(rec, person) {
    if (!rec.takenBy || rec.takenBy.id !== person.id) return 'This call is not yours';
    if (rec.booking) return 'This call is already booked';
    rec.takenBy = null;
    rec.agentJoinedAt = null;
    return null;
  },
  /** Finished without a booking: rang and they didn't want one, no answer, and so on. */
  close(rec, person, outcome, note) {
    if (rec.takenBy && rec.takenBy.id !== person.id) return `${rec.takenBy.name} has this call`;
    if (!rec.takenBy) rec.takenBy = { id: person.id, name: person.name, at: Date.now() };
    rec.desk = { outcome, note: String(note || '').slice(0, 200) || null, by: person.name, at: Date.now() };
    return null;
  },
  /** Booked by the person on the phone. */
  booked(rec, person, booking, mechanic) {
    rec.booking = { id: booking.id, mechanic: mechanic.firstName, years: mechanic.years, slot: slotEn(booking.slot), by: person.name };
    rec.desk = { outcome: 'booked', note: null, by: person.name, at: Date.now() };
    if (!rec.takenBy) rec.takenBy = { id: person.id, name: person.name, at: Date.now() };
    return null;
  },
};

/** The caller added their number on the handover screen: the desk sees it at once. */
function updateCaller(customerId, { phone, name } = {}) {
  for (const c of calls.values()) {
    if (!c.customer || c.customer.id !== customerId) continue;
    if (phone) c.customer.phone = phone;
    if (name) c.customer.name = name;
  }
}

/** Someone on the desk takes a call the assistant handed over (kept for the old desk and tests). */
function takeCall(callId, person = { id: 'desk', name: 'The desk' }) {
  const call = getCall(callId);
  if (!call) return { error: 'Call not found', status: 404 };
  const err = deskMoves.take(call, person);
  if (err) return { error: err, status: 409 };
  return { agent: deskView(call) };
}

/** The caller's own view of their call: whether someone from the team has joined. */
function callStatus(callId) {
  const call = getCall(callId);
  return call ? { agent: deskView(call) } : null;
}

module.exports = {
  startCall,
  startReminderCall,
  handleTurn,
  hangUp,
  replyText,
  liveCalls,
  takeCall,
  callStatus,
  deskMoves,
  deskView,
  updateCaller,
  useBrowserVoice,
  MAX_LISTEN_SEC,
  getCall,
  setClock: (fn) => {
    clock = fn;
    bookings.setClock(fn);
  },
};
