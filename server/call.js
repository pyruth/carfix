'use strict';

/**
 * The call: a small state machine from "what is wrong with the car" to a
 * booked visit, in one conversation.
 *
 *   problem (+ up to 2 follow-up questions) -> car -> area -> choose -> booked
 *     -> "anything else?" -> goodbye
 *
 * At "choose" the caller hears a price range and the earliest time a mechanic
 * near the car is free, and says yes, asks for another time, or says no. The
 * booking then shows on the caller's phone, where they add the exact spot.
 * Garage names are never said. We book only in CARFIX_SERVICE_CITIES
 * (Bengaluru): any other city is told so and saved to the "not serviceable
 * now" list. Every call ends with "Is there anything else I can help you
 * with?" before the goodbye. A caller who names two cars books one, then is
 * offered the other on the same call.
 *
 * At any point the call can go to a person ("handoff"): an emergency, a
 * complaint, the caller asking for someone, or the assistant failing to
 * understand. The team then sees everything collected so far. Silence is
 * never a reason to hand over: after three, the call says goodbye and ends.
 * Danger, a complaint or a request for a person is heard even after the
 * turn limit.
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
const { LANGUAGE_NAMES } = require('./team');
const staffLanguage = (id) => LANGUAGE_NAMES[id] || getLanguage(id).name;
const { splitSentences } = require('./speech');
const budget = require('./budget');
const bookings = require('./bookings');

const MAX_MISSES = 2; // failed attempts at one question before a person takes over
const MAX_SILENCES = 3; // then a goodbye; the call ends as abandoned (a reminder: nothing changes)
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
  const language = LANGUAGE_IDS.includes(lang) && config.languages.includes(lang) ? lang : config.languages.includes('en') ? 'en' : config.languages[0];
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
    lastQuestionLang: null, // the language lastQuestion was asked in
    carChoices: null, // two cars named and not yet which one: [{ name, segment, known }]
    secondCar: null, // the other car named, offered after the booking
    bookingsMade: [], // every booking made on this call: { id, mechanic, years, slot, car, codes }
    notes: [], // things the team must follow up after the call (shown on the desk)
    notServed: false, // told we are not in their city yet (saved to the not-serviceable list)
    carSizeAsked: false,
    landmarkAsked: false,
    prevJobs: null, // the jobs of the booking before, for "the same problem"
    prevProblem: '',
    elseAsks: 0,
    ...edgeFields(),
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
  releaseHolds(call);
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
    // given: false when the caller did not know the car (name "Not given"); the segment may come from "an SUV".
    car: call.car && { name: call.car.name, segment: call.car.segment, known: call.car.known, given: !call.car.missing },
    area: call.area && {
      name: call.area.name,
      zone: call.area.zone,
      city: call.area.city && call.area.city !== NO_CITY ? pricing.cityName(call.area.city) : null,
      known: call.area.known,
      given: !call.area.missing,
    },
    otherCar: call.secondCar ? call.secondCar.name : null, // a second car the caller named, not booked (yet)
    bookings: call.bookingsMade.map((b) => ({ id: b.id, car: b.car, jobs: b.codes, slot: b.slot })),
    notes: call.notes,
    offer: o && o.low !== undefined
      ? { low: o.low, high: o.high, visitFee: o.visitFee, kind: o.kind, where: o.where, slot: slotEn(o.slot) }
      : null,
    booking: call.booking,
    ...edgeView(call),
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

// "Why do you keep asking the same thing?", in our languages.
const REPEAT_COMPLAINT = /same (thing|question)|again and again|keep asking|already told|told you|baar baar|phir se wahi|बार बार|वही सवाल|திரும்ப திரும்ப|அதையே|மறுபடியும் மறுபடியும்|ಮತ್ತೆ ಮತ್ತೆ|మళ్ళీ మళ్ళీ/i;

/** Something in the caller's words we could use: then a re-ask is not a "sorry, I didn't understand". */
function hasSignal(u, r, ai) {
  return Boolean(
    (u.jobCodes && u.jobCodes.length) || u.car || u.area || u.yesNo || u.choice || u.timeDay !== null || u.timePart || u.otherTime ||
      u.timePast || u.faq || u.dontKnow || u.carSize || u.done || u.wantsHuman || u.complaint || u.emergency || u.complex || u.removal ||
      u.change || u.changeWhat || u.goBack || u.repeat || u.offTopic || u.frustrated || (u.problems && u.problems.length) ||
      (ai && ai.followUp) || r.carYear || r.yearAsked || r.contact || r.pincode || r.languageAsked || r.yesNo || rules.brandOnly(r.norm || '') ||
      (r.norm && rules.detectPick(r.norm) !== null && rules.detectPick(r.norm) !== undefined),
  );
}

/** What a turn can change. Equal before and after: nothing the caller said was used. */
function callSnapshot(call) {
  return JSON.stringify([
    call.step, call.status, call.lang, call.job, (call.jobs || []).join(','), call.car && call.car.name, call.area && call.area.name,
    call.offer && call.offer.slot && `${call.offer.slot.date} ${call.offer.slot.startHour}`, (call.offered || []).length,
    (call.bookingsMade || []).length, call.manageIntent || null, call.carYear && call.carYear.year,
    JSON.stringify(call.contact || null), call.brandMake || null, call.carTeamOffered || false,
  ]);
}

// A reply that already says sorry needs no second one.
const SAYS_SORRY = /^(sorry|माफ़|माफ|ಕ್ಷಮಿಸಿ|மன்னிக்கவும்|క్షమించండి)/i;

/**
 * The general rule (Ruthran, 13 Dec): when the caller said something and nothing changed,
 * and it was not a question we answered, a repeat they asked for, a hello or a goodbye, the
 * reply starts with "Sorry, I didn't understand that." before the question, at every step.
 */
function notUnderstood(call, text) {
  const before = call.turnBefore;
  call.turnBefore = null;
  if (!before || !text || call.status !== 'in_progress') return false;
  if (call.turnKind === 'side' || call.turnRepeat || call.turnHello || call.turnSignal) return false;
  if (SAYS_SORRY.test(text.trim())) return false;
  return callSnapshot(call) === before;
}

function payload(call, text, extra = {}) {
  if (notUnderstood(call, text)) text = `${say(call.lang, 'didNotUnderstand')} ${text}`;
  text = edgePayload(call, text);
  // The same words as last time would ignore what the caller just said: answer it first (live test, 13 Dec).
  const recent = (call.replies || []).slice(-3).map((r) => r.text);
  const repeats = Boolean(text) && recent.some((b) => b === text || b.endsWith(text));
  if (repeats && call.pendingReply && call.status === 'in_progress') text = `${call.pendingReply} ${text}`;
  call.pendingReply = null;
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
  call.lastQuestionLang = call.lang;
  const said = call.prefix ? `${call.prefix} ${text}` : text;
  call.prefix = '';
  return payload(call, said, extra);
}

/**
 * The last question, in the language the call is in now. The question is kept as text, so
 * after the caller switched language it is asked afresh for the step we are on, or a Tamil
 * caller would hear it again in Hindi (live test, 13 Dec 2026). Steps without a fresh form
 * keep the old text.
 */
function lastQuestionNow(call) {
  if (!call.lastQuestion || !call.lastQuestionLang || call.lastQuestionLang === call.lang) return call.lastQuestion;
  const { lang } = call;
  if (call.step === 'problem') return say(lang, 'askProblemPlain');
  if (call.step === 'car') return say(lang, 'askCarAgain');
  if (call.step === 'area') return areaQuestion(call, 'again');
  return call.lastQuestion;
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
  complex: 'handoffComplex',
  manage_other: 'handoffManage',
  turn_limit: 'handoffUnsure',
  off_topic: 'handoffOffTopic',
  frustrated: 'handoffFrustrated',
  language: 'handoffLanguage',
};

const ENGLISH_NAMES = { en: 'English', hi: 'Hindi', kn: 'Kannada', ta: 'Tamil', te: 'Telugu' };

function handoff(call, reason, note) {
  releaseHolds(call);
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
      call.bookingsMade.length && `Already booked on this call: ${call.bookingsMade.map((b) => b.id).join(', ')}.`,
      ...call.notes,
      ...edgeNotes(call),
      `Speaks ${ENGLISH_NAMES[call.lang] || call.lang}.`,
    ]
      .filter(Boolean)
      .join(' ');
  const key = reason === 'emergency' && call.driving ? 'handoffEmergencyDriving' : HANDOFF_PHRASE[reason];
  return payload(call, say(call.lang, key, { brand: config.brand }));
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
  const checked = carCheck(call);
  if (checked) return checked;
  const job = jobsName(call);
  if (!call.car) {
    if (call.carChoices) return askWhichCar(call);
    // The job was already said once: ask only for the car, with examples, not the whole line again.
    const again = call.step === 'car' && call.carAskedFor === job;
    call.carAskedFor = job;
    call.step = 'car';
    return ask(call, again ? say(lang, 'askCarAgain') : say(lang, 'askCar', { job }));
  }
  if (!call.area) return askWhere(call, areaQuestion(call, 'both'));
  return giveQuote(call);
}

/* ---------- the cities we book in ---------- */

const servedCities = () => pricing.servedCities();
/** The one city we book in, or null when there are several. */
const onlyCity = () => (servedCities().length === 1 ? servedCities()[0] : null);
/** "Bengaluru", in the caller's language (several joined with "and"). */
function citiesSaid(lang) {
  const names = servedCities().map((id) => pricing.cityName(id, lang));
  return names.length > 2 ? `${names.slice(0, -1).join(', ')}${say(lang, 'and')}${names.at(-1)}` : names.join(say(lang, 'and'));
}

/**
 * Where is the car? With one city: "Which area in Bengaluru is the car in?";
 * with several, the area and the city. `kind`: both (job and car), car, again.
 */
function areaQuestion(call, kind) {
  const { lang } = call;
  const plain = kind === 'again' || !call.car || call.car.missing;
  const values = { job: jobsName(call), car: call.car ? pricing.spokenCar(call.car, lang) : '' };
  const city = onlyCity();
  if (city) {
    const key = plain ? 'askAreaAgainIn' : kind === 'both' ? 'askAreaBothIn' : 'askAreaIn';
    return say(lang, key, { ...values, city: pricing.cityName(city, lang) });
  }
  return say(lang, plain ? 'askAreaAgain' : kind === 'both' ? 'askAreaBoth' : 'askArea', values);
}

/* ---------- two cars, or no car named ---------- */

const MAX_BOOKINGS = 2; // bookings on one call: one per car

/** "Which car is this booking for, the Swift or the Creta? We can book the other one next." */
function askWhichCar(call) {
  const [first, second] = call.carChoices;
  call.step = 'carPick';
  call.carAsks = 0;
  call.misses = 0;
  return ask(call, say(call.lang, 'askWhichCar', { first: pricing.spokenCar(first, call.lang), second: pricing.spokenCar(second, call.lang) }));
}

const SIZE_KEY = { hatchback: 'sizeHatchback', sedan: 'sizeSedan', suv: 'sizeSuv' };
const sizeName = (lang, segment) => say(lang, SIZE_KEY[segment] || 'sizeHatchback').replace(/^./, (c) => c.toLowerCase());

/** No model named: "Not given" on the desk and the booking; the size, if they knew it, sets the price. */
/** Asked three times and still not understood (the caller did not want the team): marked unclear. */
const carUnclear = () => ({ name: 'Unclear', segment: pricing.catalogue.defaultSegment, known: false, missing: true, unclear: true });
const MAX_CAR_TRIES = 3;

/** The car name was not understood: offer the team or another try; after three, mark it unclear and go on. */
function carMissed(call) {
  call.carAsks += 1;
  call.misses = 0;
  call.step = 'car';
  if (call.carAsks >= MAX_CAR_TRIES) {
    call.car = carUnclear();
    call.carTeamOffered = false;
    call.prefix = say(call.lang, 'carUnclearQuote');
    return null;
  }
  call.carTeamOffered = true;
  return ask(call, say(call.lang, call.carAsks >= 2 ? 'carUnclearTeam2' : 'carUnclearTeam'));
}

const carNotGiven = (size = null) => ({
  name: 'Not given',
  segment: size || pricing.catalogue.defaultSegment,
  known: false,
  missing: true,
  ...(size ? { size } : {}),
});

/* ---------- after a booking (or a no): anything else? ---------- */

/** Something for the team to follow up after the call; the desk sees it. */
function note(call, text) {
  if (!call.notes.includes(text)) call.notes.push(text);
}

/** "Is there anything else I can help you with?", after whatever `lead` says. */
function askAnythingElse(call, lead = '') {
  call.step = 'anythingElse';
  call.misses = 0;
  call.elseAsks = 0;
  if (lead) call.prefix = [call.prefix, lead].filter(Boolean).join(' ');
  return ask(call, say(call.lang, 'anythingElse'));
}

/** The goodbye. The call ends booked if anything was booked, else not served or quoted. */
function finishCall(call, lead = '') {
  const status = call.bookingsMade.length ? 'booked' : call.notServed ? 'not_served' : call.outcome && call.outcome !== 'none' ? 'done' : 'quoted';
  end(call, status);
  const bye = say(call.lang, status === 'quoted' ? 'byeNoBooking' : 'bye', { brand: config.brand });
  return payload(call, [lead, bye].filter(Boolean).join(' '));
}

/**
 * Another booking on the same call: for the second car, or for a new problem
 * when nothing was booked yet. The place stays; the problem starts again
 * (or is the one just said, or "the same" as before).
 */
function startNextBooking(call, car, u, text) {
  const prevJobs = call.jobs.length ? [...call.jobs] : call.job ? [call.job] : null;
  const prevProblem = call.problemText;
  resetProblem(call);
  call.noCount = 0;
  call.carChoices = null;
  call.prevJobs = prevJobs;
  call.prevProblem = prevProblem;
  if (car) call.car = car;
  if (call.secondCar && call.car && call.secondCar.name === call.car.name) call.secondCar = null;
  if (u && u.jobCodes.length) {
    call.problemText = String(text || '').slice(0, 400);
    if (u.problemSummary) call.problemSummary = u.problemSummary;
    return acceptJob(call, u.jobCodes, u);
  }
  if (u && u.same && prevJobs) return sameProblem(call);
  return ask(call, say(call.lang, 'askProblemFor', { car: pricing.spokenCar(call.car, call.lang) }));
}

/** "The same problem": the jobs of the booking before. */
function sameProblem(call) {
  call.problemText = call.prevProblem;
  return acceptJob(call, call.prevJobs, { problems: call.prevJobs, confidence: 'medium' });
}

/**
 * Where is the car? A caller we know is first asked about the place from
 * last time ("Is the car at Anna Nagar again?"); anyone else gets `question`.
 */
function askWhere(call, question) {
  const last = call.customer && call.customer.lastArea;
  // Not a place in a city we do not book in any more.
  if (last && last.name && !call.askedLastArea && (!last.city || pricing.isServed(last.city))) {
    call.askedLastArea = true;
    call.step = 'lastArea';
    return ask(call, say(call.lang, 'askLastArea', { area: pricing.spokenArea(last, call.lang) }));
  }
  call.step = 'area';
  return ask(call, question);
}

const label = (call, slot) => bookings.slotLabel(call.lang, slot, clock());
/** With the weekday and date always: "today, Saturday 13 December, 11 am to 1 pm". */
const fullLabel = (call, slot) => bookings.slotLabelFull(call.lang, slot, clock());

/** "A mechanic can come today, 3 to 5 pm. Shall I book it?" */
function offerLine(call) {
  const key = call.offer.where === 'workshop' ? 'offerPickup' : 'offer';
  return say(call.lang, key, { slot: label(call, call.offer.slot) });
}

/**
 * We are not in this city yet: say so, save the caller for when we are, and
 * ask if there is anything else. A "no" ends the call as not_served.
 */
function notServed(call) {
  const lastWords = call.transcript.filter((t) => t.who === 'caller').map((t) => t.text).pop() || '';
  const area = call.area && !call.area.missing ? call.area : null;
  const cityName = area && area.city && area.city !== NO_CITY ? pricing.cityName(area.city) : '';
  const place = area ? (cityName && !area.name.toLowerCase().includes(cityName.toLowerCase()) ? `${area.name}, ${cityName}` : area.name) : lastWords;
  if (!call.notServed) {
    bookings.addNotServiceable({
      source: 'call',
      callId: call.id,
      customerId: call.customer && call.customer.id,
      phone: call.customer && call.customer.phone,
      name: call.customer && call.customer.name,
      city: place,
      problem: call.problemSummary || call.problemText,
      lang: call.lang,
    });
  }
  call.notServed = true;
  call.offer = null;
  call.prefix = ''; // not "Okay, updated." before "we are not there"
  return askAnythingElse(call, say(call.lang, 'notServedOnly', { brand: config.brand, cities: citiesSaid(call.lang) }));
}

/**
 * The price range, then the earliest time a mechanic near the car is free.
 * Prices come from the catalogue and times from the bookings side, never from the AI.
 */
function giveQuote(call) {
  const { lang } = call;
  if (call.area.city === undefined || call.area.city === null) {
    // The area's own city; else, when we book in one city only, that city (an area we
    // do not know is taken as Bengaluru); else the city the caller signed up with.
    call.area.city = cityIn(call.area.missing ? '' : call.area.name) || onlyCity() || (call.customer && call.customer.city) || null;
  }
  // A city we know but do not book in (CARFIX_SERVICE_CITIES), or one we do not know at all.
  if (call.area.city === NO_CITY || (call.area.city && !pricing.isServed(call.area.city))) return notServed(call);
  if (!call.area.city) {
    // Garages are local, so the city must be known. Ask once.
    if (call.cityAsked) return notServed(call);
    call.cityAsked = true;
    call.step = 'city';
    call.misses = 0;
    return ask(call, say(lang, 'askCity'));
  }
  const codes = call.jobs.length ? call.jobs : [call.job];
  let est = bookings.estimate({ codes, segment: call.car.segment, city: call.area.city });
  if (est && call.car.unclear) {
    // The car name never came through: the range from the smallest car to the biggest.
    const all = Object.keys(pricing.catalogue.segments).map((segment) => bookings.estimate({ codes, segment, city: call.area.city }));
    est = { ...est, low: Math.min(...all.map((e) => e.low)), high: Math.max(...all.map((e) => e.high)) };
  }
  const area = call.area.missing ? null : call.area;
  // A new search, unless the caller already asked for a time: keep that wish.
  releaseHolds(call);
  const want = call.wantTime || {};
  call.wantTime = null;
  const asked = want.day != null || want.part ? slotAtHour(call, want) || bookings.findSlot({ city: call.area.city, area, day: want.day ?? null, part: want.part || null, holder: call.id }) : null;
  const slot = holdFor(call, asked || bookings.findSlot({ city: call.area.city, area, holder: call.id }), call.area.city, area);
  if (est && !slot) return noTimes(call);
  if (!est || !slot) return handoff(call, 'no_coverage');
  call.offer = { ...est, codes, slot };
  // The same car already has a visit coming (booked on another call): say so before the offer.
  const dup = !call.dupWarned && sameCarVisit(call);
  if (dup) {
    call.dupWarned = true;
    call.prefix = [call.prefix, say(lang, 'alreadyBooked', { car: pricing.spokenCar(dup.car, lang), slot: fullLabel(call, dup.slot) })].filter(Boolean).join(' ');
  }
  call.priceInterrupted = false;
  call.step = 'choose';
  call.misses = 0;
  call.noCount = 0;

  // Spoken: short sentences only. The causes and the details are on the caller's screen.
  const cost =
    est.kind === 'fixed'
      ? say(lang, 'costFixed', { job: jobsName(call), low: est.low, high: est.high })
      : unknownOnly(codes)
        ? say(lang, 'unknownCheck', { fee: est.visitFee })
        : est.low && est.high
          ? // "It says the same 299 visit for all" (13 Dec): the likely cost too, then the visit fee.
            say(lang, 'visitNeededRange', { low: est.low, high: est.high, fee: est.visitFee })
          : say(lang, 'visitNeeded', { fee: est.visitFee });
  return ask(call, `${cost} ${offerLine(call)}`);
}

/** An upcoming visit of this caller for the same car (named cars only), or null. */
function sameCarVisit(call) {
  if (!call.customer || !call.car || call.car.missing) return null;
  try {
    return upcomingVisits(call).find((b) => b.car && b.car.name === call.car.name && !call.bookingsMade.some((m) => m.id === b.id)) || null;
  } catch {
    return null;
  }
}

function book(call) {
  const o = call.offer;
  // Never the same car twice at the same time (a second call, or a repeated yes).
  const same = sameCarVisit(call);
  if (same && same.slot.date === o.slot.date && same.slot.startHour === o.slot.startHour) {
    releaseHolds(call);
    return askAnythingElse(call, say(call.lang, 'sameSlotBooked', { car: pricing.spokenCar(same.car, call.lang) }));
  }
  const result = bookings.createBooking({
    source: 'call',
    callId: call.id,
    lang: call.lang,
    customer: call.customer ? { id: call.customer.id } : null,
    problem: call.problemText,
    summary: call.problemSummary,
    transcript: call.transcript,
    codes: o.codes,
    car: { name: call.car.unclear ? 'Unclear' : call.car.missing ? 'Not given' : call.car.name, segment: call.car.segment },
    city: call.area.city,
    area: { name: call.area.missing ? null : call.area.name, zone: call.area.zone || null },
    slot: o.slot,
    ...bookingExtras(call),
  });
  if (result.error === 'slot_taken') {
    // Someone else took that time a moment ago: "That time was just taken. The next one is ...".
    if (!result.next) return handoff(call, 'no_coverage');
    o.slot = holdFor(call, result.next, call.area.city, call.area.missing ? null : call.area) || result.next;
    call.step = 'choose';
    return ask(call, say(call.lang, 'slotTaken', { slot: label(call, o.slot) }));
  }
  if (result.error) return handoff(call, 'unsure');
  const b = result.booking;
  const mechanic = bookings.getMechanic(b.mechanicId);
  // `booking` is the latest one (what the caller just heard); `bookingsMade` has them all.
  call.booking = { id: b.id, mechanic: mechanic.firstName, years: mechanic.years, slot: slotEn(b.slot) };
  call.bookingsMade.push({ ...call.booking, car: call.car.unclear ? 'Unclear' : call.car.missing ? 'Not given' : call.car.name, codes: [...o.codes] });
  if (call.customer) call.customer.lastArea = call.area.missing ? call.customer.lastArea : { name: call.area.name, zone: call.area.zone, city: call.area.city };
  const key = o.where === 'workshop' ? 'bookedPickup' : 'booked';
  call.lastSlot = b.slot;
  const done = say(call.lang, key, { id: b.id, mechanic: mechanic.firstName, slot: fullLabel(call, b.slot), brand: config.brand });
  // The other car they named: offer it now, on the same call.
  if (call.secondCar && call.bookingsMade.length < MAX_BOOKINGS) {
    call.step = 'secondCar';
    call.misses = 0;
    call.elseAsks = 0;
    call.prefix = done;
    return ask(call, say(call.lang, 'askSecondCar', { car: pricing.spokenCar(call.secondCar, call.lang) }));
  }
  return askAnythingElse(call, done);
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
const DECIDING = new Set(['choose', 'lastArea', 'anythingElse', 'secondCar', 'remind', 'remindTime', 'remindMove', 'remindCancel']);
// The step the rules read a turn at: yes/no steps as 'choose'; the car and area follow-ups as car and area.
const RULE_STEP = { carPick: 'car', carSize: 'car', landmark: 'area' };
const rulesStep = (step) => (DECIDING.has(step) ? 'choose' : RULE_STEP[step] || step);
// The step Claude is told about (brain.js STEP_NOTES).
const BRAIN_STEP = { lastArea: 'area', carSize: 'car' };

function merge(r, ai, step, text) {
  const decides = DECIDING.has(step);
  // Two cars and not which one: from Claude ("Maruti Swift and Hyundai Creta") or from the rules
  // when no word picked one out ("..., it is the Creta").
  const claudeCars = ai && ai.car ? rules.namedCars(rules.normalize(ai.car), true).cars : [];
  const cars = claudeCars.length > 1 ? claudeCars : r.cars && r.cars.length > 1 && !r.carChosen ? r.cars : [];
  // "Remove the brakes", "only AC": the rules' reading wins; Claude's remove_problem lists the jobs to keep.
  const removal = r.removal || (ai && ai.intent === 'remove_problem' ? { keep: ai.jobCodes } : null);
  return {
    cars,
    removal,
    dontKnow: Boolean(r.dontKnow),
    carSize: r.carSize || null,
    same: Boolean(r.same),
    done: Boolean(r.done),
    emergency: r.emergency || !!ai?.emergency,
    complaint: r.complaint || !!ai?.complaint,
    wantsHuman: r.wantsHuman || !!ai?.wantsHuman,
    complex: r.complex || !!ai?.complex,
    // Claude may copy the problem from earlier into a "say that again" turn, so the rules decide if a problem was said.
    repeat: (r.repeat || !!ai?.repeat) && (step !== 'problem' || !r.jobCodes.length),
    jobCodes: ai?.jobCodes?.length ? ai.jobCodes : r.jobCodes,
    confidence: ai ? ai.confidence : r.confidence,
    followUp: ai?.followUp || null,
    likelyCauses: ai?.likelyCauses || null,
    problemSummary: ai?.problemSummary || null,
    handoffNote: ai?.handoffNote || null,
    car: cars.length ? null : !claudeCars.length && r.carChosen ? r.carChosen : resolveCar(ai?.car, r.car),
    area: resolveArea(ai?.area, r.area, text, step === 'landmark' ? 'area' : step),
    choice: step === 'choose' ? ai?.choice || r.choice : null,
    // A "no" heard by the rules can never be turned into a booking.
    // A question is never a yes, from the rules or from Claude, unless they say "book"
    // (13 Dec: "ok but how much exactly" booked the visit).
    yesNo: decides ? (r.yesNo === 'no' ? 'no' : rules.asksSomething(text) && !/\b(book|buk)\b|बुक|ಬುಕ್|புக்|బుక్/i.test(text) ? null : ai?.yesNo || r.yesNo) : null,
    change: r.change || ['change_problem', 'change_car', 'change_area'].includes(ai?.intent),
    changeWhat: { change_problem: 'problem', change_car: 'car', change_area: 'area' }[ai?.intent] || r.changeWhat,
    // "Also" / "too" / "bhi" from the rules counts, unless Claude heard a clear replacement.
    addProblem: ai?.intent === 'add_problem' || (r.addProblem && ai?.intent !== 'change_problem'),
    goBack: r.goBack || ai?.intent === 'go_back',
    // "Why is it so much?" heard by the rules is always the why answer, never the "final price" one.
    faq: r.faq === 'why' ? 'why' : ai ? (ai.intent === 'question' ? ai.faq : null) || r.faq : r.faq,
    problems: ai ? (ai.problems && ai.problems.length > 1 ? ai.problems : []) : r.problems,
    // Either ear can spot an attempt to drag the call off topic.
    // "I'm busy, call me back" heard by the rules is never off topic, whatever Claude says.
    offTopic: (r.offTopic || ai?.intent === 'off_topic') && !NOT_TIME_FAQ.has(r.faq),
    // Claude can tell "you are useless" from "the AC is useless"; the word list is the backup.
    frustrated: ai ? ai.frustrated === true : r.frustrated,
    attack: r.attack,
    timeDay: decides ? ai?.timeDay ?? r.timeDay ?? weekdayOffset(ai?.timeWeekday ?? r.timeWeekday) : null,
    timePart: decides ? ai?.timePart || r.timePart : null,
    // At the list of times, Claude's "another time" counts only with time words the rules heard:
    // "Ranchha Ranchha Ranch" was taken as a time request (live, 13 Dec).
    // A price, "call me back" or "let me think" is not a request for another time.
    otherTime: decides && !NOT_TIME_FAQ.has(r.faq) && (r.otherTime || (ai?.intent === 'other_time' && (step !== 'pickTime' || r.timeDay !== null || Boolean(r.timePart) || r.timeWeekday != null))),
    timeHour: decides ? r.timeHour ?? null : null,
    // "Yesterday", when it is the last day named (rules.namesPastLast).
    timePast: decides && Boolean(r.timePast),
    // "Not today", "இன்னைக்கு வேணாம்", "aaj nahi": the time named is turned down, not asked for.
    timeDeclined: decides && (r.yesNo === 'no' || DECLINED_TIME.test(String(text || '').toLowerCase())),
  };
}

/** "Friday": days from today (IST), within the days we book ahead; null otherwise. */
function weekdayOffset(wd) {
  if (!Number.isInteger(wd) || wd < 0 || wd > 6) return null;
  const today = new Date(`${bookings.istDate()}T00:00:00Z`).getUTCDay();
  return (wd - today + 7) % 7;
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
// Tamil, Kannada, Telugu or Hindi written in English letters ("Side mirror udainju pochu"):
// speech to text often writes these, and they are not the caller switching to English.
const ROMANIZED_INDIC = /\b(naan|naanga|enna|ennoda|en|unga|illa|illai|irukku|irukkom|iruku|pochu|aachu|aagala|aagalla|aagalilla|vandi|venum|vendam|sollunga|romba|konjam|inniki|innaiku|naalaiku|nanna|nimma|beku|beda|ide|aagtilla|madi|haudu|ledu|undi|kaadu|naa|meeru|cheppandi|mera|meri|hai|nahi|nahin|kya|gaadi|chal|raha|rahi|chahiye|karo|kijiye|accha|haan)\b/i;
const romanizedIndic = (text) => {
  const hits = String(text || '').match(new RegExp(ROMANIZED_INDIC.source, 'gi'));
  return Boolean(hits && hits.length >= 1);
};

// Words that show which language a line in English letters is in (speech to text often writes
// Tamil or Hindi this way). Two of them are needed before the call changes language: "Alone phone
// nahi" (one Hindi-looking word) switched a Tamil call to Hindi, and its voice with it (13 Dec).
const ROMAN_WORDS = {
  ta: /\b(naan|naanga|enna|ennoda|unga|ungaluku|unakku|enakku|illa|illai|irukku|irukkom|iruku|irukken|pochu|aachu|aagala|aagalla|aagalilla|vandi|venum|vendam|vendaam|sollunga|solren|romba|konjam|inniki|innaiku|naalaiku|ethukku|edhukku|yen|pesura|pesuringa|pesurennu|pesunga|theriyudha|theriyala|purila|puriyala|paaru|vaanga|kekkudhu|kekka)\b/gi,
  hi: /\b(mera|meri|mere|hai|hain|nahi|nahin|kya|gaadi|gadi|chal|raha|rahi|rahe|chahiye|karo|kijiye|accha|achha|haan|kaise|kab|kitna|kitne|aap|aapko|mujhe|bolo|boliye|batao)\b/gi,
  kn: /\b(nanna|nimma|beku|beda|ide|illa|aagtilla|madi|haudu|enu|yaake)\b/gi,
  te: /\b(naa|meeru|ledu|undi|kaadu|cheppandi|enti|endhuku)\b/gi,
};
const romanCount = (text, id) => (ROMAN_WORDS[id] ? (String(text || '').match(ROMAN_WORDS[id]) || []).length : 0);

/** A turn in a language we don't serve: say which we speak (twice, in two ways), then a person. */
function unservedTurn(call, want) {
  call.unservedTurns = (call.unservedTurns || 0) + 1;
  call.unservedLang = want;
  if (call.unservedTurns >= 3) {
    call.unservedHandoff = true;
    return;
  }
  call.prefix = [call.prefix, say(call.lang, call.unservedTurns === 1 ? 'langNotServed' : 'langNotServed2')].filter(Boolean).join(' ');
}

function followLanguage(call, detected, text, mix = null) {
  // The caller asked for this language ("Tamil la pesu"): only another request, or a real sentence
  // in another script, changes it ("Friday next week Friday correct" switched a Tamil call to English).
  if (call.langPinned && !scriptOf(text)) return;
  if (!scriptOf(text)) {
    // In English letters: Tamil or Hindi words decide, not the detector's guess.
    const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
    const best = ['ta', 'hi', 'kn', 'te'].map((id) => [id, romanCount(text, id)]).sort((x, y) => y[1] - x[1])[0];
    if (best[1] >= 2 && best[0] !== call.lang && config.languages.includes(best[0])) {
      if (!call.languagesHeard.includes(best[0])) call.languagesHeard.push(best[0]);
      call.lang = best[0];
      return;
    }
    const want = mix || detected;
    if (want && want !== 'en' && want !== call.lang && ROMAN_WORDS[want]) {
      const n = romanCount(text, want);
      if (n < 2 && !(n >= 1 && words >= SWITCH_MIN_WORDS)) return; // too little to change the call's language
    }
  }
  // A language we don't serve (CARFIX_LANGUAGES): say once which ones we speak; the call keeps its language.
  const want = mix || detected;
  if (want && want !== call.lang && LANGUAGE_IDS.includes(want) && !config.languages.includes(want)) {
    const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
    if (scriptOf(text) === want || words >= SWITCH_MIN_WORDS) unservedTurn(call, want);
    return;
  }
  // An Indian language written in English letters keeps the call in its language.
  if (call.lang !== 'en' && (mix === 'en' || (!mix && detected === 'en')) && !scriptOf(text) && romanizedIndic(text)) return;
  // Rows 5 and 6: Hindi with English is Hindi, Tamil with Telugu is Tamil, plain English is English.
  if (mix && LANGUAGE_IDS.includes(mix)) {
    if (mix !== call.lang) {
      if (!call.languagesHeard.includes(mix)) call.languagesHeard.push(mix);
      call.lang = mix;
    }
    return;
  }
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

// "Wash vendaam", "no need for AC": a turned-down job means the sentence carries more than one job.
const DECLINED_TIME = /\b(not|nahi|nahin|illa|illai|beda|vaddu|vendaam|vendam|venaam|venda)\b|नहीं|வேணாம்|வேண்டாம்|இல்ல|ಬೇಡ|వద్దు|వొద్దు/;
const TURNED_DOWN = /\b(vendaam|vendam|venaam|venda|beda|vaddu|chahiye|don ?t want|do not want|no need|not needed|not required)\b|नहीं चाहिए|வேண்டாம்|வேணாம்|ಬೇಡ|వద్దు/;
const MAX_SURE_WORDS = 12; // a longer sentence may carry more than the rules saw

/**
 * CARFIX_FAST_RULES: the problem is clear from the rules alone, so Claude is
 * not asked. True only for one specific repair job (not an inspection, where
 * Claude would ask a follow-up question), with nothing else in the sentence:
 * no second problem, question, correction, price or FAQ question, turned-down
 * job, unsure car, or long story.
 */
function rulesAreSure(r, text) {
  if (r.jobCodes.length !== 1 || r.problems.length > 1) return false;
  if (pricing.getJob(r.jobCodes[0]).kind !== 'fixed') return false;
  if (r.question || r.asksPrice || r.faq || r.change || r.changeWhat || r.addProblem || r.goBack || r.repeat) return false;
  if (r.offTopic || r.attack || r.frustrated || r.languageAsked || (r.car && r.car.unsure)) return false;
  if (TURNED_DOWN.test(r.norm)) return false;
  return String(text).trim().split(/\s+/).length <= MAX_SURE_WORDS;
}

/**
 * The rules are enough when they are sure: a car or area they recognise, a
 * clear yes, no or garage choice, or danger. That saves about 3 seconds a turn.
 * Describing the problem always goes to Claude.
 */
function needsClaude(step, r, text = '') {
  if (r.emergency || r.complaint || r.wantsHuman) return false;
  if (r.noise || EDGE_STEPS.has(step)) return false;
  if (config.fastRules && step === 'problem' && rulesAreSure(r, text)) return false;
  // "I don't know" and "an SUV" are fixed words; so is a car picked by "the first one".
  if (step === 'car') return !r.dontKnow && !r.carSize && (!r.car || Boolean(r.car.unsure));
  if (step === 'carPick') return !r.car && !pickedByPosition(r);
  if (step === 'carSize') return false;
  if (step === 'area' || step === 'landmark') return !r.area && !r.dontKnow;
  if (step === 'lastArea') return !(r.yesNo || r.area);
  if (step === 'city') return false; // the city list answers this
  // At the price: "why so much?" and "remove the brakes" are answered from the rules alone.
  if (step === 'choose') return !(r.yesNo || r.timePast || r.timeDay !== null || r.timeWeekday != null || r.timePart || r.otherTime || r.faq === 'why' || r.removal);
  if (step === 'anythingElse') return !(r.yesNo || r.done || r.faq);
  if (step === 'secondCar') return !(r.yesNo || r.done);
  if (step.startsWith('remind')) return false; // a reminder is keep, change or cancel: fixed words only
  return true;
}

/** "The first one", "the second": a position in the two cars just named. */
function pickedByPosition(r) {
  const choice = rules.detectChoice(r.norm);
  return choice === 'option_1' ? 0 : choice === 'option_2' ? 1 : null;
}

const cleanText = (rawText) => String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, 500);

/**
 * Whether this turn will wait for Claude: the same decision handleTurn makes
 * (Claude on for this call and within its limits, a non-empty turn within the
 * turn limit, and needsClaude with fast-rules), with no side effects. The voice
 * socket uses it to say "Okay, one moment." first. False before any safety
 * handoff the rules hear, so the acknowledgement never comes before one.
 */
function willAskClaude(callId, rawText) {
  const call = getCall(callId);
  if (!call || call.status !== 'in_progress' || call.kind === 'reminder') return false;
  const text = cleanText(rawText);
  if (!text || call.turns + 1 > MAX_TURNS) return false;
  return asksClaude(call, rules.ruleUnderstand(text, rulesStep(call.step)), text);
}

/** The one decision both handleTurn and willAskClaude use. */
function asksClaude(call, r, text) {
  return Boolean(call.useClaude && budget.claudeAvailable() && text && needsClaude(call.step, r, text));
}

/* ---------- one turn ---------- */

/** The car is settled: the place next (or the price, if we have it). */
function carKnown(call) {
  const checked = carCheck(call);
  if (checked) return checked;
  if (call.area) return giveQuote(call);
  return askWhere(call, areaQuestion(call, 'car'));
}

/** No area: the exact spot goes on the booking page. */
function areaNotGiven(call) {
  call.area = { name: 'Area not given', zone: null, city: null, known: false, missing: true };
  call.prefix = [call.prefix, say(call.lang, 'spotLater')].filter(Boolean).join(' ');
}

/**
 * Handle one thing the caller said. Empty text means we heard nothing.
 * `heardLang` is the language speech recognition detected, if any.
 * Returns null if the call id is unknown.
 */
/* ---------- turns that are not a plain answer ---------- */

const FAQ_PHRASE = {
  fee: 'faqFee', visit: 'faqVisit', final: 'faqFinal', time: 'faqTime', pickup: 'faqPickup', pay: 'faqPay', garages: 'faqGarages', about: 'faqAbout',
  discount: 'faqDiscount', warranty: 'faqWarranty', details: 'faqDetails', hours: 'faqHours',
};
// Questions the rules hear that are never a request for another visit time.
const NOT_TIME_FAQ = new Set(['hours', 'final', 'discount', 'warranty', 'mechanicPhone', 'details', 'callback', 'later', 'pay', 'fee', 'why']);
const MAX_OFF_TOPIC = 2;
const MAX_FRUSTRATED = 2;
const MAX_JOBS = 3;

/** Say something, then the question we were waiting on, without losing our place. */
/** The caller's next visit already booked (before this call), or null. */
function upcomingVisit(call) {
  if (!call.customer || !call.customer.id || typeof bookings.bookingsForCustomer !== 'function') return null;
  const today = bookings.istDate ? bookings.istDate() : null;
  const list = (bookings.bookingsForCustomer(call.customer.id) || [])
    .filter((b) => b && b.slot && b.status !== 'cancelled' && b.status !== 'done' && (!today || b.slot.date >= today))
    .sort((a, b) => `${a.slot.date}${String(a.slot.startHour).padStart(2, '0')}`.localeCompare(`${b.slot.date}${String(b.slot.startHour).padStart(2, '0')}`));
  return list[0] || null;
}

/** "Which day?" / "When is the mechanic coming?": the time offered, the visit just booked, or one booked before. */
function whenAnswer(call) {
  const { lang } = call;
  if (call.step === 'choose' && call.offer && call.offer.slot) return payload(call, say(lang, 'faqWhenOffer', { slot: fullLabel(call, call.offer.slot) }));
  if (call.lastSlot) return payload(call, [say(lang, 'faqWhenBooked', { slot: fullLabel(call, call.lastSlot) }), lastQuestionNow(call)].filter(Boolean).join(' '));
  const before = upcomingVisit(call);
  if (before) return sayThenAgain(call, say(lang, 'faqWhenBooked', { slot: fullLabel(call, before.slot) }));
  // Nothing booked on this number: say so plainly, never "in a moment" (13 Dec: then the greeting again).
  return sayThenAgain(call, say(lang, call.offer ? 'faqWhenNone' : 'faqWhenNoBooking'));
}

/** "I'm busy, call me back": noted for the team, then a polite goodbye. Nothing is booked. */
function callMeBack(call, text) {
  releaseHolds(call);
  const phone = call.customer && call.customer.phone;
  note(call, `The caller asked to be called back${phone ? ` on ${phone}` : ''}: "${String(text).slice(0, 120)}".`);
  call.callbackAsked = true;
  return finishCall(call, say(call.lang, phone ? 'callbackOk' : 'callbackNoPhone'));
}

/** "Let me ask my wife and call back": no pressure, nothing booked, a polite goodbye. */
function thinkItOver(call) {
  releaseHolds(call);
  note(call, 'The caller wanted to think it over before booking.');
  return finishCall(call, say(call.lang, 'laterOk'));
}

function sayThenAgain(call, text) {
  // At the quotes, a short "Shall I book X?" rather than reading every price again.
  // At the car question, the short "Which car is it?" (the job was already said once).
  const again =
    call.step === 'choose' && call.offer
      ? offerLine(call)
      : call.step === 'car' && !call.car
        ? say(call.lang, 'askCarAgain')
        : call.step === 'problem' && !call.job
          ? say(call.lang, 'askProblemPlain') // never the whole greeting again
          : lastQuestionNow(call);
  return payload(call, [text, again].filter(Boolean).join(' '));
}

/** Clear what depends on the problem, so a new one starts clean. */
function resetProblem(call) {
  Object.assign(call, { job: null, jobs: [], jobCodes: [], causes: null, offer: null, followUps: 0, problemText: '', problemSummary: null, confidence: null });
  call.step = 'problem';
  call.misses = 0;
}

/** Is the call's job list the same set as `codes`? */
const sameJobs = (call, codes) => codes.length === call.jobs.length && codes.every((c) => call.jobs.includes(c));

/**
 * "Why is it so much?": built from the catalogue, never from the AI. The car's
 * size (or "a typical car"), then for each repair the parts and the labour,
 * scaled exactly as the quoted range was; for a job that needs a check, that the
 * visit finds the fault and the repair price comes after.
 */
function whyPrice(call) {
  const { lang } = call;
  const codes = call.jobs.length ? call.jobs : call.job ? [call.job] : [];
  if (!call.offer || !codes.length || !call.car) return say(lang, 'faqFinal');
  const city = call.area && call.area.city;
  const { segment } = call.car;
  const lines = [];
  if (call.car.known) lines.push(say(lang, 'whySize', { car: pricing.spokenCar(call.car, lang), size: sizeName(lang, segment) }));
  else if (call.car.size) lines.push(say(lang, 'whySizeOnly', { size: sizeName(lang, segment) }));
  else lines.push(say(lang, 'whyTypical'));
  for (const code of codes) {
    const split = pricing.partsAndLabour(code, segment, city);
    const job = pricing.jobName(code, lang);
    if (split) lines.push(say(lang, 'whyLine', { job, pl: split.parts[0], ph: split.parts[1], ll: split.labour[0], lh: split.labour[1] }));
    else lines.push(say(lang, 'whyCheck', { job }));
  }
  return lines.join(' ');
}

/**
 * Turns that are not a plain answer, at any step: annoyance, off-topic talk and
 * questions about the service (a fixed answer, then the same question again).
 */
/**
 * Any question or aside Claude answered in one line (brain.js CARFIX FACTS, honest when it
 * doesn't know): that answer first, then the question we are on. Not a miss, never "didn't
 * understand". A fixed answer the rules heard (u.faq) wins; abuse and attacks keep the guardrail.
 */
function answerAside(call, u) {
  const ai = call.turnAi;
  const useful = u.jobCodes.length || u.car || u.area || u.yesNo || u.choice || u.timeDay != null || u.timePart;
  if (!ai || !ai.reply || useful || u.attack || u.faq || u.frustrated || u.emergency) return null;
  if (!(ai.intent === 'question' || u.offTopic || call.turnAsked)) return null;
  call.turnKind = 'side';
  call.pendingReply = null; // said here, not again in front of a repeat
  call.misses = 0;
  return sayThenAgain(call, ai.reply);
}

function commonSide(call, u) {
  const { lang } = call;
  const useful = u.jobCodes.length || u.car || u.area || u.yesNo || u.choice;

  // "You are useless": say sorry and carry on; the second time, a person takes over.
  if ((u.frustrated && !useful && !u.attack) || (u.offTopic && (!useful || u.attack)) || (u.faq && !u.yesNo && !u.choice && !(call.step === 'problem' && u.jobCodes.length))) call.turnKind = 'side';
  if (u.frustrated && !useful && !u.attack) {
    call.frustrated += 1;
    if (call.frustrated >= MAX_FRUSTRATED) return handoff(call, 'frustrated');
    return sayThenAgain(call, say(lang, 'sorryFrustrated'));
  }

  const aside = answerAside(call, u);
  if (aside) return aside;

  // Guardrail: only car repair and this booking. Redirect once, then support.
  if (u.offTopic && (!useful || u.attack)) {
    call.offTopic += 1;
    if (call.offTopic >= MAX_OFF_TOPIC) return handoff(call, 'off_topic');
    return sayThenAgain(call, say(lang, 'offTopic'));
  }

  // A question about how the service works: a fixed, approved answer.
  if (u.faq && !u.yesNo && !u.choice && !(call.step === 'problem' && u.jobCodes.length)) {
    call.misses = 0;
    if (u.faq === 'why') return sayThenAgain(call, whyPrice(call));
    if (u.faq === 'when') return whenAnswer(call);
    if (u.faq === 'mechanicPhone') return sayThenAgain(call, say(lang, call.bookingsMade.length ? 'faqMechanicPhone' : 'faqMechanicPhoneNone'));
    if (u.faq === 'callback') return callMeBack(call, (call.transcript.filter((t) => t.who === 'caller').at(-1) || {}).text || '');
    if (u.faq === 'later' && !call.bookingsMade.length && (call.step === 'choose' || call.step === 'pickTime')) return thinkItOver(call);
    // Only jobs that need a check first carry the visit fee; a fixed repair has none.
    const key = u.faq === 'fee' && call.offer && !call.offer.visitFee ? 'faqNoFee' : FAQ_PHRASE[u.faq];
    return sayThenAgain(call, say(lang, key, { fee: pricing.catalogue.inspectionFee, brand: config.brand }));
  }
  return null;
}

/**
 * Taking a problem out, or keeping only one ("remove the brakes", "only AC",
 * "no AC, just brakes", "not the brakes, it is the clutch"). Removing the only
 * problem asks for the problem again; otherwise the rest stay and the price is
 * said again. Null when nothing changes.
 */
function removeProblems(call, u) {
  const { lang } = call;
  const rm = u.removal;
  let next;
  if (rm.keep) next = rm.keep.filter((c) => pricing.getJob(c));
  else if (rm.only.length) next = [...rm.only];
  else next = [...call.jobs.filter((c) => !rm.removed.includes(c)), ...rm.others.filter((c) => !call.jobs.includes(c))];
  next = [...new Set(next)].slice(0, MAX_JOBS);
  if (sameJobs(call, next)) return null;
  if (!next.length) {
    resetProblem(call);
    return ask(call, say(lang, 'changeProblem'));
  }
  const dropped = call.jobs.filter((c) => !next.includes(c));
  const added = next.filter((c) => !call.jobs.includes(c));
  call.jobs = next;
  call.job = next[0];
  call.jobCodes = next;
  const inspect = next.find((c) => pricing.getJob(c).kind === 'inspect');
  call.causes = inspect ? call.causes || pricing.jobCauses(inspect, lang) || null : null;
  call.misses = 0;
  if (!added.length) call.prefix = say(lang, 'removedJob', { job: dropped.map((c) => pricing.jobName(c, lang)).join(say(lang, 'and')) });
  else if (call.offer) call.prefix = say(lang, 'updated');
  if (call.offer && call.step === 'choose') {
    if (u.car && u.car.name !== call.car.name) call.car = u.car;
    if (u.area && u.area.name !== call.area.name) call.area = u.area;
    return giveQuote(call);
  }
  if (u.car) call.car = u.car;
  if (u.area) call.area = u.area;
  return continueAfterProblem(call);
}

/**
 * Callers do not move in a straight line. Before the normal step, handle:
 * off-topic talk, questions about the service, changing, adding or removing a
 * problem, changing the car or place, going back, and asking for another visit time.
 * Returns a reply, or null to carry on with the step as usual.
 */
function sideTurn(call, u, text) {
  const { lang } = call;
  const useful = u.jobCodes.length || u.car || u.area || u.yesNo || u.choice;

  const common = commonSide(call, u);
  if (common) return common;

  // Go back one question.
  if (u.goBack && !useful) {
    call.misses = 0;
    if (call.step === 'choose' || call.step === 'city' || call.step === 'lastArea') {
      call.area = null;
      call.offer = null;
      call.areaAsks = 0;
      call.cityAsked = false;
      call.step = 'area';
      return ask(call, areaQuestion(call, 'again'));
    }
    if (call.step === 'area' || call.step === 'landmark') {
      call.car = null;
      call.carChoices = null;
      call.carAsks = 0;
      call.step = 'car';
      return ask(call, say(lang, 'askCarAgain'));
    }
    if (call.step === 'car' || call.step === 'carPick' || call.step === 'carSize') {
      call.carChoices = null;
      resetProblem(call);
      return ask(call, say(lang, 'changeProblem'));
    }
  }

  if (call.step === 'problem' || !call.job) return null;

  // "Remove the brakes", "only AC": take problems out; the rest stay and the price is said again.
  if (u.removal) {
    const removed = removeProblems(call, u);
    if (removed) return removed;
  }

  // A new or extra problem after we moved on. People remember things late,
  // so another problem is added, unless they say it replaces the first.
  const newCodes = u.jobCodes.filter((c) => !call.jobs.includes(c));
  const replaces = u.changeWhat === 'problem' || (u.change && !u.addProblem && newCodes.length && !u.car && !u.area);
  if (u.changeWhat === 'problem' && !newCodes.length) {
    // Claude heard a "change" naming only problems we already have ("only the AC"): keep just those.
    const keep = u.jobCodes.filter((c) => call.jobs.includes(c));
    if (keep.length && !sameJobs(call, keep)) return removeProblems(call, { ...u, removal: { keep } });
    if (!keep.length) {
      resetProblem(call);
      return ask(call, say(lang, 'changeProblem'));
    }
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
  // ("Actually the car is in Whitefield" names a place: that is a change of place.)
  if (u.changeWhat === 'car' && !u.car && !u.area) {
    call.car = null;
    call.carChoices = null;
    call.offer = null;
    call.step = 'car';
    call.carAsks = 0;
    call.carSizeAsked = false;
    return ask(call, say(lang, 'askCarAgain'));
  }
  if (u.changeWhat === 'area' && !u.area && !u.car) {
    call.area = null;
    call.offer = null;
    call.step = 'area';
    call.areaAsks = 0;
    call.cityAsked = false;
    call.landmarkAsked = false;
    return ask(call, areaQuestion(call, 'again'));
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

    if (u.timePast) return pastDay(call);
    // Another day or time: the first window a mechanic near the car is free then.
    if (u.timeDay !== null || u.timePart || u.otherTime) return offerTimes(call, u);
  }
  // A changed or added problem before the quotes: carry on asking for what is missing.
  if (changed) {
    if (u.car) call.car = u.car;
    if (u.area) call.area = u.area;
    return continueAfterProblem(call);
  }
  return null;
}

/**
 * "Is there anything else I can help you with?": no (or thanks) ends the call;
 * a question gets its fixed answer; another car or, when nothing is booked, a
 * new problem gets its own booking on this call; a new problem for a car
 * already booked, or a change to a booking, is noted for the team to call back.
 * Never a handoff for not being understood: one more ask, then the goodbye.
 */
function anythingElseTurn(call, u, text) {
  const { lang } = call;
  const common = commonSide(call, u);
  if (common) return common;
  const booked = call.bookingsMade.length > 0;
  const bookedCar = (name) => call.bookingsMade.some((b) => b.car === name);
  const otherCar = u.car && u.car.known && !bookedCar(u.car.name) && (!call.car || u.car.name !== call.car.name || !booked) ? u.car : null;
  const asksMore = u.jobCodes.length || otherCar || (u.cars && u.cars.length > 1);

  // Told we are not in their city, they name a place we do book in: the price for it after all.
  if (call.notServed && !booked && call.job && call.car && u.area && !u.jobCodes.length) {
    const city = u.area.city || cityIn(text) || onlyCity();
    if (city && city !== NO_CITY && pricing.isServed(city)) {
      call.notServed = false;
      call.area = { ...u.area, city };
      return giveQuote(call);
    }
  }
  if (asksMore) {
    if (call.notServed) return askAnythingElse(call, say(lang, 'notServedAgain', { cities: citiesSaid(lang) }));
    if (u.cars && u.cars.length > 1 && !otherCar) {
      // Two more cars at once: the first not booked yet.
      const next = u.cars.find((c) => !bookedCar(c.name));
      if (next && call.bookingsMade.length < MAX_BOOKINGS) return startNextBooking(call, next, u, text);
    }
    if (otherCar && call.bookingsMade.length < MAX_BOOKINGS) return startNextBooking(call, otherCar, u, text);
    // Nothing booked yet (they said no to the price): the new problem gets its own price.
    if (!booked) return startNextBooking(call, call.car, u, text);
    // The car is already booked (or this is a third booking): no second visit from the
    // assistant; the team calls back to add it.
    const names = u.jobCodes.map((c) => pricing.jobName(c, 'en')).join(' and ');
    note(call, `After booking ${call.bookingsMade.map((b) => b.id).join(', ')}, the caller also asked about ${names || 'another car'}${otherCar ? ` (${otherCar.name})` : ''}: "${text.slice(0, 120)}". Call them back.`);
    const job = u.jobCodes.length ? u.jobCodes.map((c) => pricing.jobName(c, lang)).join(say(lang, 'and')) : pricing.spokenCar(otherCar, lang);
    return askAnythingElse(call, say(lang, 'notedJob', { job }));
  }
  // "Cancel the booking" right after booking: cancel that visit (13 Dec: it said goodbye and kept it).
  if (booked && CANCEL_WORDS.test(text)) {
    const b = bookings.getBooking(call.bookingsMade.at(-1).id);
    if (b) {
      call.manage = true; // the inbound manage flow: confirm, cancel, then "anything else?"
      call.manageIntent = 'cancel';
      return manageVisit(call, b, u, text);
    }
  }
  // A change to a booking already made: the team calls back to update it.
  if (booked && (u.change || u.changeWhat || u.removal || u.goBack || (u.area && !u.done))) {
    note(call, `After booking ${call.bookingsMade.map((b) => b.id).join(', ')}, the caller asked to change it: "${text.slice(0, 120)}". Call them back.`);
    return askAnythingElse(call, say(lang, 'notedChange'));
  }
  if (u.done || u.yesNo === 'no') return finishCall(call);
  call.elseAsks += 1;
  if (call.elseAsks >= 3) return finishCall(call);
  if (u.yesNo === 'yes') return ask(call, say(lang, 'anythingElseWhat'));
  return ask(call, say(lang, 'anythingElseAgain'));
}

/** "Do you want to book the Creta too?" */
function secondCarTurn(call, u, text) {
  const { lang } = call;
  const common = commonSide(call, u);
  if (common) return common;
  const car = call.secondCar;
  if (u.yesNo === 'no' || (u.done && u.yesNo !== 'yes')) {
    note(call, `The caller also has a ${car.name}; not booked on this call.`);
    call.secondCar = null;
    return askAnythingElse(call);
  }
  if (u.yesNo === 'yes' || u.jobCodes.length || u.same) return startNextBooking(call, car, u, text);
  call.elseAsks += 1;
  if (call.elseAsks >= 2) {
    note(call, `The caller also has a ${car.name}; not booked on this call.`);
    call.secondCar = null;
    return askAnythingElse(call);
  }
  return ask(call, lastQuestionNow(call));
}

/**
 * A turn past MAX_TURNS. Danger, a complaint or a request for a person still
 * reach the right person; anything else ends the call as before. The rules
 * decide alone: no model call on a call that has run out of turns.
 */
function pastTurnLimit(call, text) {
  const r = text ? rules.ruleUnderstand(text, rulesStep(call.step)) : null;
  if (r && r.emergency) return handoff(call, 'emergency');
  if (r && r.complaint) return handoff(call, 'complaint');
  if (r && r.wantsHuman) return handoff(call, 'caller_asked');
  // Only the goodbye was left: say it, rather than hand a finished call to a person.
  if (call.step === 'anythingElse' || call.step === 'secondCar') return finishCall(call);
  return handoff(call, 'turn_limit');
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
  call.turnRepeat = false;
  call.turnHello = false;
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

  const text = cleanText(rawText);
  // What the call knew before this turn: if nothing changes, the caller was not understood (payload).
  call.turnBefore = text ? callSnapshot(call) : null;
  call.turnSignal = true; // until the words are read: early answers (safety, driving) never apologise
  // Only real words count toward the turn limit: silence or noise never sends a call to a person.
  if (text && !rules.isNoise(text)) call.turns += 1;
  // The caller's words are kept before any limit, so the team always sees them.
  const history = [...call.transcript];
  if (text) call.transcript.push({ who: 'caller', text, at: Date.now() });
  if (call.turns > MAX_TURNS) return pastTurnLimit(call, text);

  if (!text) {
    const waiting = edgeSilence(call);
    if (waiting) return waiting;
    call.silences += 1;
    // Silence after "anything else?": one reprompt at most, then the goodbye (never a person).
    if (call.step === 'anythingElse' || call.step === 'secondCar') {
      if (call.silences >= 2) return finishCall(call);
      if (call.step === 'secondCar') {
        note(call, `The caller also has a ${call.secondCar.name}; not booked on this call.`);
        call.secondCar = null;
        call.step = 'anythingElse';
      }
      return ask(call, say(call.lang, 'anythingElseAgain'));
    }
    if (call.silences >= MAX_SILENCES) {
      // A silent reminder call never changes the booking and never needs a person.
      if (call.kind === 'reminder') {
        const b = bookings.getBooking(call.reminderFor);
        return finishReminder(call, 'none', 'remindKept', { slot: b ? label(call, b.slot) : '' });
      }
      // Silence is never a reason to hand a call to a person: say goodbye and end it.
      end(call, 'abandoned');
      return payload(call, say(call.lang, 'noInputBye'));
    }
    // The second time, ask the question again in other words than "I could not hear you".
    if (call.silences === 2 && call.lastQuestion) return payload(call, lastQuestionNow(call));
    return payload(call, say(call.lang, 'noInput'));
  }
  call.silences = 0;
  // "Hello?" alone: greet them back (a different line each time), then the question we are
  // on (live test, 13 Dec 2026: "hello" got silence, or "Sorry, I did not catch that").
  if (onlyHello(text)) {
    call.turnHello = true; // a hello back, not a "sorry"
    const question = call.step === 'problem' && !call.job ? say(call.lang, 'askProblemPlain') : lastQuestionNow(call);
    call.hellos = (call.hellos || 0) + 1;
    call.prefix = say(call.lang, `helloBack${((call.hellos - 1) % 3) + 1}`);
    return ask(call, question || say(call.lang, 'askProblemPlain'));
  }
  const early = edgeBeforeTurn(call, text);
  if (early) return early;

  if (call.step === 'problem') call.problemText = `${call.problemText} ${text}`.trim().slice(0, 400);

  // The rules know yes, no and times on the steps that ask for them.
  const r = rules.ruleUnderstand(text, rulesStep(call.step));
  // Names the desk taught ("Halasuru is in Indiranagar") count as a known area.
  if (!r.area && call.kind !== 'reminder') r.area = bookings.aliasArea(text);
  const wantsAi = asksClaude(call, r, text);
  const ai = wantsAi
    ? await brain.understand({
        text,
        step: BRAIN_STEP[call.step] || call.step,
        transcript: history,
        known: {
          job: call.job,
          jobs: call.jobs,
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

  followLanguage(call, ai?.language || heardLang || r.language, text, r.langMix);
  // "Can we talk in English?", "ಕನ್ನಡದಲ್ಲಿ ಮಾತಾಡಿ": the language they ask for, whatever they spoke it in.
  // Not "Why are you speaking Hindi?" said in Tamil (13 Dec): a language named in a complaint is not asked for.
  const why = /\b(why|ethukku|edhukku|yen|kyun|kyon|yaake|endhuku)\b|क्यों|ஏன்|எதுக்கு|ಯಾಕೆ|ఎందుకు/i.test(text);
  // Asked for a language we don't serve ("Kannada-la pesu"): never switched to; told, then a person.
  if (r.languageAsked && !why && LANGUAGE_IDS.includes(r.languageAsked) && !config.languages.includes(r.languageAsked) && r.languageAsked !== call.lang) {
    unservedTurn(call, r.languageAsked);
    if (call.unservedTurns >= 2) call.unservedHandoff = true;
  } else if (r.languageAsked && !(why && r.languageAsked === call.lang) && r.languageAsked !== call.lang && LANGUAGE_IDS.includes(r.languageAsked) && !(why && !scriptOf(text) && romanCount(text, r.languageAsked) < 1)) {
    call.lang = r.languageAsked;
    call.langPinned = true; // asked for: English-letter speech never switches away from it
    if (!call.languagesHeard.includes(call.lang)) call.languagesHeard.push(call.lang);
  }
  if (call.unservedHandoff) {
    // Kept speaking a language we don't serve: a person who speaks it. The line is said in
    // their language, and the desk ticket's language routes it to a speaker.
    call.lang = call.unservedLang;
    return handoff(call, 'language', `Caller speaks ${ENGLISH_NAMES[call.unservedLang] || call.unservedLang}, which the assistant does not; needs a person who speaks it.`);
  }
  // "…can someone come tomorrow morning" before any price: used for the first offer.
  if (r.timeAsked && !call.offer && call.step !== 'choose' && call.step !== 'pickTime') call.wantTime = r.timeAsked;
  const u = merge(r, ai, call.step, text);
  // Said before a repeated question (payload): Claude's own answer to what they said, or a short
  // fixed line when they sound fed up. Never when they asked to hear it again.
  call.turnRepeat = Boolean(u.repeat); // "say that again": the same question, no apology
  call.turnSignal = hasSignal(u, r, ai);
  const fedUp = u.frustrated || REPEAT_COMPLAINT.test(text);
  call.pendingReply = u.repeat && !fedUp ? null : ai && ai.reply ? ai.reply : fedUp ? say(call.lang, 'askingAgain') : null;
  edgeMerge(call, u, r, ai);

  // Safety exits come before anything else.
  if (u.emergency) return handoff(call, 'emergency', u.handoffNote);
  if (u.complaint) return handoff(call, 'complaint', u.handoffNote);
  if (u.wantsHuman) return handoff(call, 'caller_asked', u.handoffNote);
  // Insurance, flood damage, an engine rebuild: more than we can quote on the phone (before a booking only).
  if (u.complex && !call.bookingsMade.length && call.kind !== 'reminder') return handoff(call, 'complex', u.handoffNote);
  if (u.repeat && call.lastQuestion) return payload(call, lastQuestionNow(call));
  call.turnAi = ai || null; // answerAside: Claude's one-line answer to a question or an aside
  call.turnAsked = rules.asksSomething(text);
  // A question at any step ("do you also repair bikes?" at the car question) is answered before
  // the step's own "didn't get that" path, which would count it as a miss (13 Dec).
  // A question with a fixed answer (u.faq, from the rules or Claude) too: before the step's miss path.
  const plain = !(u.jobCodes.length || u.car || u.area || u.yesNo || u.choice || u.timeDay != null || u.timePart);
  const aside = call.kind === 'reminder' ? null : answerAside(call, u) || (u.faq && plain ? commonSide(call, u) : null);
  if (aside) return aside;
  const edge = edgeTurn(call, u, r, text);
  if (edge) return edge;

  if (call.kind === 'reminder' || (call.manage && call.step.startsWith('remind'))) return reminderTurn(call, u, text);
  if (call.step === 'anythingElse') return anythingElseTurn(call, u, text);
  if (call.step === 'secondCar') return secondCarTurn(call, u, text);

  // Two cars named and not which one: remember both, and ask once the problem is known.
  if (u.cars.length > 1 && !call.car && call.step !== 'carPick') {
    call.carChoices = u.cars;
    if (call.job && call.step !== 'problem') {
      if (u.area && !call.area) call.area = u.area;
      return askWhichCar(call);
    }
  }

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
      // The next booking on this call: "the same problem" as the one before.
      if (u.same && call.prevJobs) return sameProblem(call);
      // A real car problem that fits no job: send a mechanic to look.
      if (call.followUps > 0 && call.problemSummary) return acceptJob(call, ['GEN-INSPECT'], u);
      // They gave the car or the place first: keep it and ask for the problem, without counting a miss.
      if (u.car || u.area) return ask(call, say(call.lang, 'askProblemNext'));
      // Row 9: a fault we have no job for ("the glovebox is broken"): a mechanic looks first.
      if (r.problemSign && !ai) return acceptJob(call, ['GEN-INSPECT'], { ...u, confidence: 'low' });
      return missOrAsk(call, 'askProblemAgain');
    }

    case 'car': {
      if (!call.car && call.carTeamOffered && !u.car && !u.carSize) {
        // "Shall I connect you to our team, or will you say the car name again?"
        const yn = rules.detectYesNo(rules.normalize(text));
        if (u.wantsHuman || yn === 'yes') return handoff(call, 'unsure');
        if (yn === 'no') {
          call.carTeamOffered = false;
          return ask(call, say(call.lang, 'carSayAgain'));
        }
      }
      if (!call.car) {
        if (u.carSize) {
          // "It's an SUV, I don't know the model": the size is enough for the price.
          call.car = carNotGiven(u.carSize);
          call.prefix = say(call.lang, 'sizeNoted', { size: sizeName(call.lang, u.carSize) });
        } else if (u.dontKnow && !call.carSizeAsked) {
          // Not knowing the model: ask the size once, never the same question again.
          call.carSizeAsked = true;
          call.step = 'carSize';
          call.misses = 0;
          return ask(call, say(call.lang, 'askCarSize'));
        } else {
          const free = ai || u.dontKnow ? null : rules.freeTextAnswer(text);
          if (free) call.car = { name: free, segment: pricing.catalogue.defaultSegment, known: false };
          else if (!u.dontKnow) {
            const missed = carMissed(call);
            if (missed) return missed;
          } else {
            call.car = carNotGiven();
            call.prefix = say(call.lang, 'typicalCar');
          }
        }
      }
      return carKnown(call);
    }

    case 'carSize': {
      // "Small car, sedan or SUV?": a size sets the price; not knowing again means a typical car.
      if (!call.car) {
        const free = u.carSize || u.dontKnow || ai ? null : rules.freeTextAnswer(text);
        if (u.carSize) {
          call.car = carNotGiven(u.carSize);
          call.prefix = say(call.lang, 'sizeNoted', { size: sizeName(call.lang, u.carSize) });
        } else if (free) call.car = { name: free, segment: pricing.catalogue.defaultSegment, known: false };
        else {
          call.car = carNotGiven();
          call.prefix = say(call.lang, 'typicalCar');
        }
      }
      return carKnown(call);
    }

    case 'carPick': {
      // "Which car is this booking for, the Swift or the Creta?"
      const choices = call.carChoices || [];
      const at = pickedByPosition(r);
      let pick = call.car || (at !== null ? choices[at] : null) || (u.cars.length > 1 ? choices[0] : null);
      if (!pick) {
        if (++call.carAsks < 2) return ask(call, lastQuestionNow(call));
        pick = choices[0];
        call.prefix = say(call.lang, 'carPickFirst', { car: pricing.spokenCar(pick, call.lang) });
      }
      call.car = pick;
      call.secondCar = choices.find((c) => c.name !== pick.name) || null;
      call.carChoices = null;
      call.carAsks = 0;
      return carKnown(call);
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
      return ask(call, areaQuestion(call, 'again'));
    }

    case 'area': {
      if (!call.area) {
        if (!call.areaSaid) call.areaSaid = String(text || '').slice(0, 120); // the caller's first words for it, for the desk
        if (u.dontKnow && !call.landmarkAsked) {
          // Not knowing the area: ask for a landmark once.
          call.landmarkAsked = true;
          call.step = 'landmark';
          call.misses = 0;
          return ask(call, say(call.lang, 'askLandmark'));
        }
        const free = ai || u.dontKnow ? null : rules.freeTextAnswer(text);
        if (free) call.area = { name: free, zone: null, city: cityIn(text), known: false };
        else if (++call.areaAsks < 2 && !u.dontKnow) return ask(call, areaQuestion(call, 'again'));
        else areaNotGiven(call);
      }
      return giveQuote(call);
    }

    case 'landmark': {
      // A landmark is kept as the place; not knowing again: the city we book in, and the
      // exact spot on the booking page.
      if (!call.area) {
        const free = ai || u.dontKnow ? null : rules.freeTextAnswer(text);
        if (free) call.area = { name: free, zone: null, city: cityIn(text), known: false, landmark: true };
        else areaNotGiven(call);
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
      const chosen = chooseEdge(call, u);
      if (chosen) return chosen;
      if (u.yesNo === 'yes') return book(call);
      if (u.yesNo === 'no') {
        call.noCount += 1;
        if (call.noCount >= 2) return askAnythingElse(call, say(call.lang, 'nothingBooked'));
        call.misses = 0;
        return ask(call, say(call.lang, 'notBooked'));
      }
      return missOrAsk(call, 'askChoiceAgain');
    }

    default:
      return payload(call, '');
  }
}

/* ---------- "okay", "hello" while no answer is asked for ---------- */

// Words a caller says to show they are listening, not to answer: "okay", "hello", "aam", "haan".
// "Hello?" on a phone call means: are you there? Answered, never skipped.
const HELLO = new Set(['hello', 'hallo', 'helo', 'hi', 'hey', 'हेलो', 'हैलो', 'ಹಲೋ', 'ஹலோ', 'హలో']);
function onlyHello(text) {
  const words = rules.normalize(text).trim().split(' ').filter(Boolean);
  return words.length > 0 && words.length <= 3 && words.every((w) => HELLO.has(w));
}

const BACKCHANNEL = new Set([
  'ok', 'okay', 'okk', 'okey', 'hello', 'hallo', 'hi', 'hey', 'yes', 'yeah', 'yep', 'ya', 'yaa', 'hmm', 'hm', 'mm', 'mhm', 'um', 'uh', 'ah', 'i', 'i mean', 'so', 'right', 'sure', 'fine', 'alright', 'ok ok',
  'haan', 'han', 'haa', 'ha', 'ji', 'haan ji', 'achha', 'accha', 'theek hai', 'thik hai', 'हाँ', 'हां', 'जी', 'हाँ जी', 'अच्छा', 'ठीक है', 'हेलो', 'हैलो',
  'haudu', 'sari', 'hu', 'ಹೌದು', 'ಸರಿ', 'ಹಲೋ', 'ಓಕೆ',
  'aam', 'aama', 'aamaa', 'aamam', 'seri', 'sari sari', 'ஆமா', 'ஆமாம்', 'சரி', 'ஹலோ', 'ஓகே', 'ம்', 'ம்ம்',
  'avunu', 'sare', 'అవును', 'సరే', 'హలో', 'ఓకే', 'హా',
]);

/**
 * True when the caller only said "okay" / "hello" / "aam" while the agent is waiting
 * for the problem: on a phone call that is not an answer, so the agent stays quiet
 * and keeps listening instead of asking the same question again.
 */
function isBackchannel(callId, text) {
  const call = getCall(callId);
  if (!call || call.status !== 'in_progress' || call.step !== 'problem' || call.job) return false;
  // A yes/no follow-up question was asked: "ஆமா" or "yes" is the answer, never a backchannel.
  if (call.followUps > 0) return false;
  if (onlyHello(text)) return false; // "hello?" wants an answer
  const norm = rules.normalize(text).trim();
  if (!norm) return false;
  if (BACKCHANNEL.has(norm)) return true;
  const words = norm.split(' ');
  return words.length <= 3 && words.every((w) => BACKCHANNEL.has(w));
}

/**
 * True when a short piece is a whole answer to the question being asked: a car we know
 * at the car question, an area we know at the area question. The voice server then hands
 * it on after the short pause instead of the long one.
 */
function isCompleteAnswer(callId, text) {
  const call = getCall(callId);
  if (!call || call.status !== 'in_progress') return false;
  const norm = rules.normalize(text);
  if (!norm) return false;
  if (['car', 'carPick'].includes(call.step)) return Boolean(rules.detectCar(norm));
  if (['area', 'landmark', 'lastArea'].includes(call.step)) return Boolean(rules.detectArea(norm));
  return false;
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
  if (call.manage) return finishManage(call, outcome, key, values);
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
    releaseHolds(call);
    call.step = 'remindTime';
    call.misses = 0;
    return ask(call, say(lang, 'remindAskTime'));
  };
  const offerTime = () => {
    const later = !hasTime && u.otherTime;
    const want = { city: b.city, area: b.area, exceptBookingId: b.id };
    // "Make it evening" about a visit tomorrow means tomorrow evening.
    const day = u.timeDay !== null ? u.timeDay : u.timePart ? bookings.dayOffset(b.slot.date) : null;
    releaseHolds(call);
    const slot = holdFor(call, bookings.findSlot({ ...want, day, part: u.timePart, after: later ? b.slot : null, holder: call.id }), b.city, b.area);
    call.step = 'remindMove';
    call.misses = 0;
    if (slot) {
      call.offer = { slot };
      return ask(call, say(lang, 'remindOffer', { slot: label(call, slot) }));
    }
    const earliest = holdFor(call, bookings.findSlot({ ...want, holder: call.id }), b.city, b.area);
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
        const moved = bookings.reschedule(b.id, call.offer.slot, 'customer', b.customer.id, { holder: call.id, holdId: call.offer.slot.holdId || null });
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
  return ask(call, say(call.lang, key, { brand: config.brand, cities: citiesSaid(call.lang) }));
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

/* ---------- the owner's edge cases (December 2026, docs/edge-cases-plan.md) ---------- */

// Steps only these edge cases use; each is read by the rules alone (no Claude call).
//   pullOver     row 2: "Please pull over somewhere safe first. I'll wait."
//   pickTime     rows 11 to 13: three free times were offered
//   offerPerson  rows 11 and 13: "Would you like me to connect you to a person?"
//   contact      row 3: whose name and number the mechanic should call
//   manageWhich  row 16: which of the caller's visits to move or cancel
const EDGE_STEPS = new Set(['pullOver', 'pickTime', 'offerPerson', 'contact', 'manageWhich']);
for (const step of EDGE_STEPS) DECIDING.add(step);
Object.assign(HANDOFF_PHRASE, { driving: 'handoffDriving', declined_check: 'handoffCheckDeclined', times: 'handoffTimes' });

const PULL_OVER_WAIT_MS = 20 * 1000; // then a person takes the call
const HOLD_MS = 3 * 60 * 1000; // an offered time is held this long for the caller
const MAX_TIME_ASKS = 2;

function edgeFields() {
  return {
    driving: false, // row 2: the caller said they are driving
    drivingAsked: false,
    drivingPending: false,
    pullOverAt: null,
    resumeStep: null,
    heldReply: null,
    urgent: false, // row 1: danger with a person, child or animal
    otherOwner: false, // row 3: someone else's car
    contact: null, // { name, phone } for the mechanic to call
    contactAsks: 0,
    contactAsked: false,
    brandMake: null, // row 7: a brand with no model
    brandAsks: 0,
    carChecked: null,
    unlistedAsked: false,
    carYear: null, // row 8: { year, how }
    offered: [], // rows 11 to 13: the free times read out, each held
    timeAsks: 0,
    priceInterrupted: false, // row 20
    noisyStep: null, // row 19
    manage: false, // row 16: an inbound call about a visit already booked
    manageChoices: null,
    manageIntent: null,
    manageAsks: 0,
    historyFor: null, // row 26
    carHistory: [],
  };
}

/** What the desk sees of these cases (the call's packet). */
function edgeView(call) {
  return {
    urgent: call.urgent || (call.status === 'handoff' && call.handoffReason === 'emergency'),
    peopleAtRisk: call.urgent,
    driving: call.driving,
    contact: call.contact,
    carYear: call.carYear ? call.carYear.year : null,
    carHistory: call.carHistory, // the same car's jobs in the last 12 months; [] for a new car
    carIsNew: Boolean(call.customer && call.car && !call.car.missing && call.historyFor === call.car.name && !call.carHistory.length),
    languageEnded: call.endedAt ? staffLanguage(call.lang) : null, // the desk is in English
    offeredTimes: call.step === 'pickTime' ? call.offered.map(slotEn) : [],
    managing: call.manage ? call.reminderFor : null,
  };
}

/** Lines for the person who takes the call over. */
function edgeNotes(call) {
  return [
    call.urgent && 'URGENT: a person, child or animal is with the car.',
    call.driving && 'The caller was driving.',
    call.carYear && `Model year: ${call.carYear.year}.`,
    call.contact && `Contact for the mechanic: ${[call.contact.name, call.contact.phone].filter(Boolean).join(', ')}.`,
    call.carHistory.length && `Same car, last 12 months: ${call.carHistory.map((h) => h.text).join('; ')}.`,
  ].filter(Boolean);
}

/** The extra fields a booking from this call carries. */
function bookingExtras(call) {
  const o = call.offer || {};
  return {
    holdId: (o.slot && o.slot.holdId) || null,
    ...(call.contact ? { contact: { name: call.contact.name || null, phone: call.contact.phone || null } } : {}),
    ...(call.carYear ? { carYear: call.carYear.year } : {}),
  };
}

/* ----- holds: an offered time is kept for this caller (rows 11 to 14) ----- */

const canHold = () => typeof bookings.holdSlot === 'function';

/** Hold `slot` for this call: the slot (with holdId), the next free one if it was just taken, or null. */
function holdFor(call, slot, city, area) {
  if (!slot) return null;
  if (!canHold()) return slot;
  const res = bookings.holdSlot({ slot, city, area, holder: call.id, ttlMs: HOLD_MS }) || {};
  if (res.hold) return { ...slot, mechanicId: res.hold.mechanicId, holdId: res.hold.id };
  if (res.error !== 'slot_taken') return slot; // not a time question (bad slot, no holder): offer it unheld
  if (!res.next) return null;
  const again = bookings.holdSlot({ slot: res.next, city, area, holder: call.id, ttlMs: HOLD_MS }) || {};
  return again.hold ? { ...res.next, mechanicId: again.hold.mechanicId, holdId: again.hold.id } : null;
}

/** Let every time held for this call go (declined, a new offer, the call ended). */
function releaseHolds(call) {
  call.offered = [];
  if (typeof bookings.releaseHoldsFor === 'function') bookings.releaseHoldsFor(call.id);
}

/** The next `count` free times, today first. */
function freeSlots(call, { count = 3, day = null, part = null } = {}) {
  const city = call.area.city;
  const area = call.area.missing ? null : call.area;
  if (typeof bookings.nextFreeSlots === 'function') return bookings.nextFreeSlots({ city, area, count, day, part, holder: call.id }) || [];
  const out = [];
  let after = null;
  while (out.length < count) {
    const s = bookings.findSlot({ city, area, day, part, after, holder: call.id });
    if (!s) break;
    out.push(s);
    after = s;
  }
  return out;
}

/** "today, 3 to 5 pm, today, 5 to 7 pm or tomorrow, 9 to 11 am" */
function joinOr(lang, items) {
  return items.length > 1 ? `${items.slice(0, -1).join(', ')}${say(lang, 'or')}${items.at(-1)}` : items.join('');
}

/** No free time in the next 14 days: say so, and offer a person. */
function noTimes(call, lead = '') {
  releaseHolds(call);
  call.step = 'offerPerson';
  call.misses = 0;
  call.personAsks = 0;
  return ask(call, [lead, say(call.lang, 'timesNone'), say(call.lang, 'offerPerson')].filter(Boolean).join(' '));
}

/** Three free times, each held, read out; or none, and a person offered. */
function offerList(call, lead = '', want = {}) {
  releaseHolds(call);
  const area = call.area.missing ? null : call.area;
  let list = freeSlots(call, want);
  // Nothing free that day or part of the day: the next free times at all.
  if (!list.length && (want.day != null || want.part)) list = freeSlots(call);
  list = list.map((s) => holdFor(call, s, call.area.city, area)).filter(Boolean);
  if (!list.length) return noTimes(call, lead);
  call.offered = list;
  call.step = 'pickTime';
  call.misses = 0;
  call.timeAsks = 0;
  return ask(call, [lead, say(call.lang, 'timesOffer', { slots: joinOr(call.lang, list.map((s) => label(call, s))) })].filter(Boolean).join(' '));
}

/**
 * "Yesterday": a day that has gone is never booked. Say so, then the same offer or list of
 * times again, so the caller hears why and what we can do (live test, 13 Dec 2026: the
 * agent repeated the offer and then jumped to tomorrow).
 */
function pastDay(call) {
  call.misses = 0;
  call.pastAsks = (call.pastAsks || 0) + 1;
  // The second time: other times to choose from; the third: a person. Never the same line again.
  if (call.pastAsks >= 3) {
    releaseHolds(call);
    call.step = 'offerPerson';
    call.personAsks = 0;
    return ask(call, [say(call.lang, 'pastDay'), say(call.lang, 'offerPerson')].join(' '));
  }
  if (call.pastAsks >= 2) return offerList(call, say(call.lang, 'pastDay'), {});
  call.prefix = [call.prefix, say(call.lang, 'pastDay')].filter(Boolean).join(' ');
  if (call.step === 'pickTime' && call.offered.length) {
    return ask(call, say(call.lang, 'timesOffer', { slots: joinOr(call.lang, call.offered.map((s) => label(call, s))) }));
  }
  return ask(call, offerLine(call));
}

/** "At 4:30": the free window that holds that hour (3 to 5 pm), on the day asked, or null. */
function slotAtHour(call, { day = null, part = null, hour = null } = {}) {
  if (hour == null) return null;
  const list = freeSlots(call, { count: 12, day, part });
  return list.find((s) => s.startHour <= hour && hour < s.startHour + (s.hours || 2)) || null;
}

/** "Can it be tomorrow evening?": that time if a mechanic is free, else the next three free times. */
function offerTimes(call, u) {
  const o = call.offer;
  const area = call.area.missing ? null : call.area;
  const later = u.otherTime && u.timeDay === null && !u.timePart;
  call.misses = 0;
  // A day turned down ("not today", "இன்னைக்கு வேணாம்") is never offered again: the next day's times.
  if (u.timeDeclined && u.timeDay !== null && !u.timePart && u.yesNo !== 'yes') return offerList(call, '', { day: u.timeDay + 1 });
  releaseHolds(call);
  const atHour = u.timeHour != null ? slotAtHour(call, { day: u.timeDay, part: u.timePart, hour: u.timeHour }) : null;
  const found = atHour || bookings.findSlot({ city: call.area.city, area, day: u.timeDay, part: u.timePart, after: later ? o.slot : null, holder: call.id });
  // The day already offered, turned down ("not today", "இன்னைக்கு வேணாம்"): never the same
  // line again; the next day's free times instead. "Can you come tomorrow?" for the offered
  // tomorrow is not turned down, and a yes still books it.
  const same = found && o.slot && found.date === o.slot.date && found.startHour === o.slot.startHour;
  if (same && u.yesNo !== 'yes' && u.timeDeclined) return offerList(call, '', { day: bookings.dayOffset(o.slot.date) + 1 });
  const held = found ? holdFor(call, found, call.area.city, area) : null;
  if (held) {
    o.slot = held;
    call.step = 'choose';
    if (u.yesNo === 'yes') return book(call);
    return ask(call, offerLine(call));
  }
  const lead = later ? '' : say(call.lang, 'timeFull');
  return offerList(call, lead, { day: u.timeDay ?? null, part: u.timePart || null });
}

/** Which of the offered times the caller means, as an index, or null. */
function pickedTime(call, u, r) {
  const list = call.offered;
  const pick = r.pick !== null && r.pick !== undefined ? r.pick : rules.detectPick(r.norm);
  if (pick === 'last') return list.length - 1;
  if (typeof pick === 'number' && pick < list.length) return pick;
  // "The evening one", "tomorrow": the one time that fits.
  if (u.timeDay !== null || u.timePart) {
    const PARTS = { morning: [9, 11], afternoon: [13, 15], evening: [17] };
    const fits = list
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => (u.timeDay === null || bookings.dayOffset(s.date) === u.timeDay) && (!u.timePart || PARTS[u.timePart].includes(s.startHour)));
    if (fits.length === 1) return fits[0].i;
  }
  if (u.yesNo === 'yes' && list.length === 1) return 0;
  return null;
}

/** Three times were read out: book the one picked; none suits: a person. */
const NONE_OF_THEM = /\b(none|neither|nothing works|koi nahi|koi bhi nahi|yaavudu illa|edhuvum illa|ethuvum illa|edi vaddu|edee vaddu)\b|कोई नहीं|कोई भी नहीं|ಯಾವುದೂ|எதுவும்|ఏదీ/i;

function pickTimeTurn(call, u, r, text = '') {
  if (u.timePast) return pastDay(call); // before "no": "no, yesterday" is not "none of these"
  const at = pickedTime(call, u, r);
  if (at !== null) {
    const slot = call.offered[at];
    for (const s of call.offered) if (s !== slot && s.holdId && typeof bookings.releaseHold === 'function') bookings.releaseHold(s.holdId);
    call.offered = [];
    call.offer.slot = slot;
    call.step = 'choose';
    return chooseEdge(call, { ...u, yesNo: 'yes' }) || book(call);
  }
  // "Not today" to a list of today's times: the next day's, not a person.
  if (u.timeDeclined && u.timeDay !== null && !u.timePart) return offerList(call, '', { day: u.timeDay + 1 });
  if (u.yesNo === 'no' || u.done || NONE_OF_THEM.test(text)) {
    // Not satisfied with the times: a person, at the end.
    releaseHolds(call);
    call.step = 'offerPerson';
    call.personAsks = 0;
    return ask(call, say(call.lang, 'offerPerson'));
  }
  if (u.timeDay !== null || u.timePart || u.otherTime) return offerTimes(call, u);
  call.timeAsks += 1;
  if (call.timeAsks >= MAX_TIME_ASKS) {
    releaseHolds(call);
    call.step = 'offerPerson';
    call.personAsks = 0;
    return ask(call, say(call.lang, 'offerPerson'));
  }
  // Nothing we can use: say so first, so it is never the same words with no reason.
  if (call.offered && call.offered.length) {
    return ask(call, say(call.lang, 'timesOffer', { slots: joinOr(call.lang, call.offered.map((s) => label(call, s))) }));
  }
  return ask(call, lastQuestionNow(call));
}

/** "Would you like me to connect you to a person?" */
function offerPersonTurn(call, u) {
  if (u.yesNo === 'yes') return handoff(call, 'times');
  if (u.yesNo === 'no' || u.done || (call.personAsks = (call.personAsks || 0) + 1) >= 2) {
    call.offer = null;
    return askAnythingElse(call, say(call.lang, 'nothingBooked'));
  }
  return ask(call, lastQuestionNow(call));
}

/* ----- the price and the yes (rows 3, 9, 11, 20) ----- */

const unknownOnly = (codes) => codes.length === 1 && codes[0] === 'GEN-INSPECT';

/**
 * Before the usual yes / no at the price: a yes to a price line that was cut off
 * hears the price once more; a yes for someone else's car asks whose number the
 * mechanic should call; a no to "a mechanic will need to look" goes to a person;
 * a second unclear reply hears three free times. Null: carry on as usual.
 */
function chooseEdge(call, u) {
  const o = call.offer;
  if (!o) return null;
  if (u.yesNo === 'yes') {
    // A yes said with the caller's own price or terms ("it costs 200 rupees, book it"): our price first.
    if (call.priceInterrupted || u.moneyClaim) {
      call.priceInterrupted = false;
      const line = o.kind === 'fixed' ? say(call.lang, 'confirmPrice', { low: o.low, high: o.high }) : say(call.lang, 'confirmVisit', { fee: o.visitFee });
      return ask(call, line);
    }
    if (call.otherOwner && !call.contact && !call.contactAsked) {
      call.contactAsked = true;
      call.step = 'contact';
      call.misses = 0;
      return ask(call, say(call.lang, 'askContact'));
    }
    return null;
  }
  if (u.yesNo === 'no') {
    if (unknownOnly(o.codes || [])) return handoff(call, 'declined_check');
    releaseHolds(call);
    return null;
  }
  // Nothing clear: ask again once (the usual line), then read out three free times.
  if (!u.yesNo && !u.faq && call.step === 'choose' && call.misses >= 1) return offerList(call);
  return null;
}

/** "Whose name and number should the mechanic call?" Then the booking. */
function contactTurn(call, u, text) {
  const said = rules.detectContact(text);
  // "No", "yes", "thanks" are not a name.
  if ((u.yesNo || u.done) && !said.phone) said.name = null;
  const own = /\b(my number|same number|call me|this number|mera number|mere number|en number|nanna number|naa number)\b/i.test(text) || u.yesNo === 'no';
  call.contact = { name: (call.contact && call.contact.name) || said.name || null, phone: (call.contact && call.contact.phone) || said.phone || null };
  if (own || (call.contact.name && call.contact.phone)) {
    if (!call.contact.name && !call.contact.phone) call.contact = null;
    if (call.contact && call.contact.name) call.prefix = say(call.lang, 'contactNoted', { name: call.contact.name });
    if (call.contact) note(call, `Contact for the mechanic: ${[call.contact.name, call.contact.phone || "the caller's number"].filter(Boolean).join(', ')}.`);
    call.step = 'choose';
    return book(call);
  }
  call.contactAsks += 1;
  // Keep the time held while they find the number.
  if (call.offer && call.offer.slot) call.offer.slot = holdFor(call, call.offer.slot, call.area.city, call.area.missing ? null : call.area) || call.offer.slot;
  if (call.contactAsks >= 2) {
    if (!call.contact.name && !call.contact.phone) call.contact = null;
    else note(call, `Contact for the mechanic (incomplete): ${[call.contact.name, call.contact.phone].filter(Boolean).join(', ')}.`);
    call.step = 'choose';
    return book(call);
  }
  if (call.contact.name && !call.contact.phone) return ask(call, say(call.lang, 'askContactNumber'));
  return ask(call, say(call.lang, 'askContactAgain'));
}

/**
 * Row 20: the socket tells us a reply was cut off before the caller's "yes".
 * Only the price line matters: the next yes hears the price once more.
 * `promptKind` is the reply's prompt id ("v1.choose") or a word for it.
 */
function noteInterrupted(callId, { promptKind } = {}) {
  const call = getCall(callId);
  if (!call || call.status !== 'in_progress') return false;
  const kind = String(promptKind || '');
  const aboutPrice = kind ? /choose|price|quote|offer/i.test(kind) : true;
  if (aboutPrice && call.step === 'choose' && call.offer) {
    call.priceInterrupted = true;
    return true;
  }
  return false;
}

/* ----- the car: a brand only, or a model not in our list (row 7) ----- */

/** A short name for an example model: "i20" in English, "ಐ20" if the catalogue has it in Kannada. */
function exampleName(car, lang) {
  const spoken = pricing.spokenCar(car, lang);
  return spoken === car.name ? car.name.split(' ').slice(1).join(' ') || car.name : spoken;
}

function askBrand(call, make) {
  call.brandMake = make;
  call.brandAsks += 1;
  call.car = null;
  call.step = 'car';
  call.misses = 0;
  const examples = joinOr(call.lang, rules.brandExamples(make).map((c) => exampleName(c, call.lang)));
  return ask(call, say(call.lang, call.brandAsks > 1 ? 'brandAskAgain' : 'brandAsk', { brand: rules.brandSpoken(make, call.lang), examples }));
}

/**
 * A car that is not one of ours, checked once: a brand only ("my Hyundai") is
 * asked which model; a model the parts table knows ("Elantra") gets a rough
 * price for its size; anything else gets the size question, or the team.
 */
function carCheck(call) {
  const car = call.car;
  if (!car || car.known || car.missing || car.size || call.step === 'carSize' || call.carChecked === car.name) return null;
  if (!/\p{L}/u.test(car.name)) return null; // "123": kept as said, as before
  if (rules.detectYesNo(rules.normalize(car.name))) {
    // "Just book it" is not a car: ask once more, then a typical car.
    call.car = null;
    return carMissed(call);
  }
  call.carChecked = car.name;
  const make = rules.brandOnly(car.name);
  if (make && call.brandAsks < 2) return askBrand(call, make);
  const unlisted = rules.detectUnlistedCar(rules.normalize(car.name));
  if (unlisted) {
    call.car = { name: unlisted.name, segment: unlisted.segment, known: false, size: unlisted.segment };
    call.carChecked = unlisted.name;
    call.prefix = [call.prefix, say(call.lang, 'unlistedKnown', { car: unlisted.name, size: sizeName(call.lang, unlisted.segment) })].filter(Boolean).join(' ');
    return null;
  }
  call.unlistedAsked = true;
  call.carSizeAsked = true;
  call.step = 'carSize';
  call.misses = 0;
  if (make) {
    // A brand twice and still no model: the size gives a rough price.
    call.car = { name: make, segment: pricing.catalogue.defaultSegment, known: false };
    call.carChecked = make;
    return ask(call, say(call.lang, 'askCarSize'));
  }
  return ask(call, say(call.lang, 'unlistedSize', { car: car.name }));
}

const TEAM_WORDS = /\b(team|connect|person|human|agent|someone|staff)\b|टीम|ಟೀಮ್|ತಂಡ|டீம்|టీమ్/i;

/** The answer to the size question for a model not in our list. */
function unlistedSizeTurn(call, u, text) {
  if (TEAM_WORDS.test(text) && !u.carSize) return handoff(call, 'caller_asked');
  if (u.carSize) {
    call.car = { ...call.car, segment: u.carSize, size: u.carSize };
    call.prefix = say(call.lang, 'sizeNoted', { size: sizeName(call.lang, u.carSize) });
  } else {
    call.car = { ...call.car, segment: pricing.catalogue.defaultSegment };
    call.prefix = say(call.lang, 'typicalCar');
  }
  call.step = 'car';
  if (u.area && !call.area) call.area = u.area;
  return carKnown(call);
}

/* ----- one turn: before the rules, after merge, and the new steps ----- */

const saidRealWords = (text) => String(text || '').trim().split(/\s+/).length;

/** Turns handled before anything is understood: back from pulling over; a noisy line. */
function edgeBeforeTurn(call, text) {
  if (call.step === 'pullOver') {
    call.step = call.resumeStep || 'problem';
    const r0 = rules.ruleUnderstand(text, rulesStep(call.step));
    const safe = !r0.emergency && !r0.complaint && !r0.wantsHuman;
    // "Okay", "pulled over", "done": carry on from the question we held back.
    if (safe && (r0.pulledOver || (saidRealWords(text) <= 3 && !r0.jobCodes.length && !r0.car && !r0.area))) {
      const held = call.heldReply;
      call.heldReply = null;
      return payload(call, [say(call.lang, 'pulledOverThanks'), held].filter(Boolean).join(' '));
    }
    call.heldReply = null; // they are talking about the car: carry on with what they said
  }
  // Row 19: only noise or "hmm": ask once at this question, then the usual paths.
  if (rules.isNoise(text) && call.noisyStep !== call.step) {
    call.noisyStep = call.step;
    return payload(call, say(call.lang, 'noisy'));
  }
  return null;
}

/** Silence while waiting for the caller to pull over: wait about 20 s, then a person. */
function edgeSilence(call) {
  if (call.step !== 'pullOver') return null;
  if (Date.now() - call.pullOverAt < PULL_OVER_WAIT_MS) return payload(call, '');
  return handoff(call, 'driving');
}

/** The rules' reading of edge cases, folded into the turn (before the safety exits). */
function edgeMerge(call, u, r, ai) {
  if (r.driving) call.driving = true;
  if (r.urgent) call.urgent = true;
  if (u.emergency && !r.emergency && ai && ai.emergency && /child|kid|baby|dog|pet|person|people|passenger/i.test(ai.handoffNote || '')) call.urgent = true;
  if (r.otherOwner) call.otherOwner = true;
  u.moneyClaim = Boolean(r.moneyClaim);
  // Row 4: abuse is annoyance (sorry, then a person); rule-changing attempts are off topic.
  if (r.abusive) u.frustrated = true;
  if (r.attackMore) {
    u.offTopic = true;
    u.attack = true;
  }
  // Row 10: two symptoms of one fault are one job.
  if (r.sameFault) {
    u.jobCodes = [r.sameFault];
    u.problems = [];
    u.followUp = null;
    u.sameFault = true;
  }
  // Row 12: a Bengaluru pincode is the area.
  if (!u.area && r.pincode && call.step !== 'contact') u.area = r.pincode;
}

/** The car's model year, said or asked about (row 8). A reply, or null. */
function yearTurn(call, u, r) {
  if (r.carYear) {
    const correcting = call.carYear && r.carYear.year !== call.carYear.year && (u.change || /(^|\s)(no|not|sorry|actually|wrong|nahi|illa|ledu|alla)(\s|$)/.test(r.norm));
    // Only the year ("it's 2017", "5 saal purani"): never an area or a car name.
    const onlyYear = !u.jobCodes.length && !(u.car && u.car.known) && !(u.area && u.area.known) && !u.carSize && r.norm.split(' ').length <= 5;
    const first = !call.carYear;
    if (first || correcting) call.carYear = r.carYear;
    if (onlyYear) {
      call.turnKind = 'side'; // their year, read back: an answer, not a miss
      const key = first || correcting ? 'yearUpdated' : 'yearReadBack';
      return sayThenAgain(call, say(call.lang, key, { year: call.carYear.year }));
    }
  }
  if (r.yearAsked && call.carYear && !u.jobCodes.length && !u.yesNo) call.turnKind = 'side';
  if (r.yearAsked && call.carYear && !u.jobCodes.length && !u.yesNo) return sayThenAgain(call, say(call.lang, 'yearReadBack', { year: call.carYear.year }));
  return null;
}

/** New steps and the cases that come before the usual step (after the safety exits). */
function edgeTurn(call, u, r, text) {
  // Row 2: driving and no danger: "Please pull over" first; the reply waits (edgePayload).
  if (call.driving && !call.drivingAsked && call.kind !== 'reminder') {
    call.drivingAsked = true;
    call.drivingPending = true;
  }
  const year = yearTurn(call, u, r);
  if (year) return year;
  if (u.sameFault && call.step === 'problem') call.prefix = say(call.lang, 'sameFault');

  switch (call.step) {
    case 'pickTime':
      return commonSide(call, u) || pickTimeTurn(call, u, r, text);
    case 'offerPerson':
      return offerPersonTurn(call, u);
    case 'contact':
      return contactTurn(call, u, text);
    case 'manageWhich':
      return manageWhichTurn(call, u, r);
    case 'carSize':
      if (call.unlistedAsked && call.car) return unlistedSizeTurn(call, u, text);
      return null;
    case 'car':
      // "Which Hyundai is it?": not sure, or no model again: ask once more.
      if (call.brandMake && call.brandAsks < 2 && !(u.car && u.car.known) && !u.carSize) {
        if (u.area && !call.area) call.area = u.area;
        return askBrand(call, call.brandMake);
      }
      break;
    default:
  }
  // Row 16: a signed-in caller wants to move or cancel a visit.
  const manage = manageIntent(call, r, text);
  if (manage === 'other_phone') return handoff(call, 'manage_other', 'Wants to move or cancel a visit booked from another number.');
  if (manage) return startManage(call, manage, u, text);
  return null;
}

/** The reply goes out as usual, except: held back while the caller pulls over; the car's history refreshed. */
function edgePayload(call, text) {
  refreshHistory(call);
  if (!call.drivingPending) return text;
  call.drivingPending = false;
  if (call.status !== 'in_progress' || !text) return text;
  call.heldReply = text;
  call.resumeStep = call.step;
  call.step = 'pullOver';
  call.pullOverAt = Date.now();
  return say(call.lang, 'pullOver');
}

/* ----- the same car's history, for the desk only (row 26) ----- */

function refreshHistory(call) {
  if (!call.customer || !call.car || call.car.missing || call.historyFor === call.car.name) return;
  call.historyFor = call.car.name;
  call.carHistory = [];
  if (typeof bookings.carHistory !== 'function') return;
  try {
    const list = bookings.carHistory({ customerId: call.customer.id, carName: call.car.name, sinceMonths: 12 }) || [];
    call.carHistory = list.slice(0, 10).map((h) => {
      const jobs = h.jobs || (h.name ? [h.name] : h.code ? [pricing.jobName(h.code, 'en')] : []);
      return { bookingId: h.bookingId || null, date: h.date, jobs, text: h.text || `${jobs.join(' + ')}, ${h.date}` };
    });
  } catch (err) {
    console.warn(`[call] car history: ${err.message}`);
  }
}

/* ----- moving or cancelling a visit on an inbound call (row 16) ----- */

const VISIT_WORDS = /(visit|booking|appointment|slot|mechanic|विज़िट|विजिट|बुकिंग|अपॉइंटमेंट|मैकेनिक|ಭೇಟಿ|ವಿಸಿಟ್|ಬುಕಿಂಗ್|ಮೆಕ್ಯಾನಿಕ್|விசிட்|புக்கிங்|மெக்கானிக்|విజిట్|బుకింగ్|మెకానిక్)/i;
const MOVE_WORDS = /\b(move|shift|reschedul\w*|postpone|prepone|change|cancel\w*|badal\w*|maath\w*|maatr\w*|marchu\w*|marchandi)\b|बदल|कैंसिल|कैंसल|रद्द|आगे|ಬದಲ|ರದ್ದು|ಕ್ಯಾನ್ಸಲ್|ಮುಂದೂಡ|மாத்த|மாற்ற|கேன்சல்|ரத்து|தள்ளி|మార్చ|క్యాన్సిల్|రద్దు|వాయిదా/i;

/** 'cancel' or 'reschedule' when a signed-in caller asks to change a visit, else null. */
function manageIntent(call, r, text) {
  if (call.kind !== 'booking' || call.manage || call.bookingsMade.length) return null;
  if (!['problem', 'anythingElse'].includes(call.step)) return null;
  const intent = r.bookingIntent;
  const words = VISIT_WORDS.test(text) && MOVE_WORDS.test(text);
  if (!words && !/reschedul|postpone|रीशेड्यूल|ರೀಶೆಡ್ಯೂಲ್|ரீஷெட்யூல்|రీషెడ్యూల్/i.test(text)) return null;
  if (!call.customer) return 'other_phone'; // not signed in: the desk finds the visit
  if (CANCEL_WORDS.test(text) && intent !== 'reschedule') return 'cancel';
  return 'reschedule';
}

/** The caller's visits still to come, soonest first. */
function upcomingVisits(call) {
  const now = clock().getTime();
  const starts = (b) => Date.parse(`${b.slot.date}T${String(b.slot.startHour).padStart(2, '0')}:00:00+05:30`);
  return (bookings.bookingsForCustomer(call.customer.id) || [])
    .map((v) => bookings.getBooking(v.id))
    .filter((b) => b && ['booked', 'confirmed'].includes(b.status) && starts(b) >= now)
    .sort((a, b) => starts(a) - starts(b));
}

function startManage(call, intent, u, text) {
  const list = upcomingVisits(call);
  if (!list.length) {
    call.turnKind = 'side'; // understood: they want to change a visit, and there is none
    if (call.step === 'anythingElse') return askAnythingElse(call, say(call.lang, 'manageNone').split(/(?<=[.।?])\s/)[0]);
    return ask(call, say(call.lang, 'manageNone'));
  }
  call.manage = true;
  call.manageIntent = intent;
  call.manageAsks = 0;
  if (list.length === 1) return manageVisit(call, list[0], u, text);
  call.manageChoices = list.map((b) => b.id);
  call.step = 'manageWhich';
  call.misses = 0;
  const items = list.slice(0, 4).map((b) => say(call.lang, 'manageItem', { slot: label(call, b.slot), car: pricing.spokenCar(b.car, call.lang) }).replace(/^./, (c) => c.toLowerCase()));
  return ask(call, say(call.lang, 'manageWhich', { count: list.length, list: joinOr(call.lang, items) }));
}

/** One visit picked: the reminder call's keep, change or cancel steps take it from here. */
function manageVisit(call, b, u, text) {
  call.reminderFor = b.id;
  call.manageChoices = null;
  call.step = 'remind';
  call.misses = 0;
  call.prefix = say(call.lang, 'manageOne', { slot: label(call, b.slot), car: pricing.spokenCar(b.car, call.lang) });
  const wantsSomething = call.manageIntent === 'cancel' || CANCEL_WORDS.test(text) || CHANGE_WORDS.test(text) || u.timeDay !== null || u.timePart || u.otherTime;
  if (!wantsSomething) return ask(call, say(call.lang, 'manageAsk'));
  // "Cancel" or "move" heard: the same step the reminder call takes for those words.
  const intentText = call.manageIntent === 'cancel' && !CANCEL_WORDS.test(text) ? `${text} cancel` : text;
  return reminderTurn(call, u, intentText);
}

/** "Which one is it?": by position, day, car or job. */
function manageWhichTurn(call, u, r) {
  const list = (call.manageChoices || []).map((id) => bookings.getBooking(id)).filter(Boolean);
  const pick = rules.detectPick(r.norm);
  let b = pick === 'last' ? list.at(-1) : typeof pick === 'number' ? list[pick] : null;
  if (!b && u.car) b = list.find((x) => x.car.name === u.car.name) || null;
  if (!b && u.timeDay !== null) {
    const same = list.filter((x) => bookings.dayOffset(x.slot.date) === u.timeDay);
    if (same.length === 1) b = same[0];
  }
  if (!b && u.jobCodes.length) {
    const same = list.filter((x) => x.jobs.some((j) => u.jobCodes.includes(j.code)));
    if (same.length === 1) b = same[0];
  }
  if (b) return manageVisit(call, b, { ...u, timeDay: null, timePart: null, otherTime: false }, call.manageIntent === 'cancel' ? 'cancel' : 'change');
  call.manageAsks += 1;
  if (call.manageAsks >= 2) return handoff(call, 'unsure');
  return ask(call, lastQuestionNow(call));
}

/** A visit kept, moved or cancelled on an inbound call: say so, then "anything else?". */
function finishManage(call, outcome, key, values) {
  call.outcome = outcome;
  // A visit booked on this call, then cancelled on it: no longer this call's booking.
  if (outcome === 'cancelled') call.bookingsMade = call.bookingsMade.filter((b) => b.id !== call.reminderFor);
  const MANAGE_KEY = { remindKept: 'manageKept', remindMoved: 'manageMoved', remindCancelled: 'manageCancelled' };
  call.manage = false; // done with that visit; the call goes on
  call.step = 'anythingElse';
  return askAnythingElse(call, say(call.lang, MANAGE_KEY[key] || key, values));
}

module.exports = {
  startCall,
  startReminderCall,
  handleTurn,
  willAskClaude,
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
  noteInterrupted,
  isBackchannel,
  isCompleteAnswer,
  lastQuestionNow: (callId) => {
    const c = getCall(callId);
    return c ? lastQuestionNow(c) : null;
  },
  setClock: (fn) => {
    clock = fn;
    bookings.setClock(fn);
  },
};
