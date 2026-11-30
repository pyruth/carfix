'use strict';

/**
 * The call: a small state machine from "what is wrong with the car" to a
 * booked visit, in one conversation.
 *
 *   problem (+ up to 2 follow-up questions) -> car -> area -> choose -> booked
 *
 * At any point the call can go to a person ("handoff"): an emergency, a
 * complaint, the caller asking for someone, or the assistant failing to
 * understand. The team then sees everything collected so far.
 *
 * After booking, the mechanic's final quote reaches the caller as a message,
 * and nothing is done until the caller approves it.
 */

const crypto = require('node:crypto');
const config = require('./config');
const pricing = require('./pricing');
const rules = require('./rules');
const brain = require('./brain');
const { say, msg, getLanguage, LANGUAGE_IDS, slotText } = require('./phrases');
const { splitSentences } = require('./speech');
const budget = require('./budget');

const MAX_MISSES = 2; // failed attempts at one question before a person takes over
const MAX_SILENCES = 3;
const MAX_FOLLOW_UPS = 2;
const MAX_TURNS = 20; // a public demo call cannot run on and on
const MAX_LISTEN_SEC = 120; // Sarvam listening per call; then the browser's own voice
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

function createCall({ lang, deskId, visitor }) {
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
    deskId: typeof deskId === 'string' ? deskId.slice(0, 64) : '',
    lang: language,
    languagesHeard: [],
    useClaude: claudeOk && paid,
    useSarvam: sarvamOk && paid,
    // Why this call uses the browser voice although Sarvam is set up, so the caller can be told.
    voiceNotice: !config.sarvamEnabled ? null : !sarvamOk ? 'credits_used' : refused || null,
    listenedSec: 0,
    status: 'in_progress', // in_progress | booked | quoted | handoff | abandoned
    step: 'problem', // problem | car | area | choose | done | handoff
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
    prefix: '',
    confidence: null,
    causes: null,
    car: null,
    area: null,
    quote: null,
    selectedN: null,
    booking: null,
    finalQuote: null,
    inbox: [],
    understoodBy: null,
    claudeMs: [],
    lastQuestion: '',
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

function deskView(call) {
  const q = call.quote;
  const now = call.endedAt || Date.now();
  return {
    callId: call.id,
    startedAt: call.createdAt,
    endedAt: call.endedAt,
    durationSec: Math.round((now - call.createdAt) / 1000),
    status: call.status,
    step: call.step,
    handoffReason: call.handoffReason,
    handoffNote: call.handoffNote,
    agentJoinedAt: call.agentJoinedAt || null,
    language: getLanguage(call.lang).name,
    languageId: call.lang,
    languagesHeard: call.languagesHeard.map((id) => getLanguage(id).name),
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
          kind: call.quote ? call.quote.kind : pricing.getJob(call.job).kind,
          where: call.quote ? call.quote.where : pricing.getJob(call.job).where,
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
    quote: q && {
      low: q.low,
      high: q.high,
      fee: q.fee,
      kind: q.kind,
      where: q.where,
      selectedN: call.selectedN,
      options: q.options.map((o) => ({
        n: o.n, tags: o.tags, garage: o.garageEn, rating: o.rating, reviews: o.reviews,
        price: o.price, low: o.low, high: o.high, slot: o.slotTextEn, suggested: o.suggested,
      })),
    },
    booking: call.booking,
    finalQuote: call.finalQuote,
    turns: call.turns,
    transcript: call.transcript.map((t) => ({ who: t.who, text: t.text })),
  };
}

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
    inbox: call.inbox,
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

/* ---------- messages to the caller's phone ---------- */

function pushInbox(call, message) {
  call.inbox.push({ id: `m${call.inbox.length + 1}`, at: Date.now(), lang: call.lang, ...message });
}

function quotesMessage(call) {
  const { lang } = call;
  const q = call.quote;
  return {
    type: 'quotes',
    title: msg(lang, 'quotesTitle'),
    job: jobsName(call),
    car: call.car.missing ? null : call.car.name,
    area: call.area.missing ? null : call.area.name,
    where: msg(lang, q.where === 'workshop' ? 'pickup' : 'doorstep'),
    note: q.kind === 'inspect' ? msg(lang, 'quotesNoteVisit', { fee: q.fee, low: rupees(q.low), high: rupees(q.high) }) : msg(lang, 'quotesNote'),
    kind: q.kind,
    fee: q.fee,
    suggestedLabel: msg(lang, 'suggested'),
    options: q.options.map((o) => ({
      n: o.n, tags: o.tags.map((t) => msg(lang, t)), suggested: o.suggested, garage: o.garage,
      rating: o.rating, reviews: o.reviews, price: o.price, low: o.low, high: o.high, slot: o.slotText,
    })),
  };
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
};

const ENGLISH_NAMES = { en: 'English', hi: 'Hindi', kn: 'Kannada', ta: 'Tamil', te: 'Telugu' };

function handoff(call, reason, note) {
  call.status = 'handoff';
  call.step = 'handoff';
  call.handoffReason = reason;
  call.endedAt = Date.now();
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
  const code = codes[0];
  call.jobCodes = codes;
  call.job = code;
  call.jobs = [code];
  call.confidence = u.confidence;
  call.misses = 0;
  if (pricing.getJob(code).kind === 'inspect') {
    call.causes = u.likelyCauses || pricing.jobCauses(code, call.lang) || null;
  }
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
  if (!call.area) {
    call.step = 'area';
    return ask(call, say(lang, 'askAreaBoth', { job, car: pricing.spokenCar(call.car, lang) }));
  }
  return giveQuote(call);
}

function giveQuote(call) {
  const { lang } = call;
  if (call.area.city === undefined || call.area.city === null) call.area.city = cityIn(call.area.missing ? '' : call.area.name);
  if (call.area.city === NO_CITY) return handoff(call, 'no_coverage');
  if (!call.area.city) {
    // Garages are local, so the city must be known. Ask once, then hand over.
    if (call.cityAsked) return handoff(call, 'no_coverage');
    call.cityAsked = true;
    call.step = 'city';
    call.misses = 0;
    return ask(call, say(lang, 'askCity'));
  }
  const q = pricing.buildQuote({
    code: call.job,
    codes: call.jobs.length ? call.jobs : [call.job],
    segment: call.car.segment,
    zone: call.area.zone,
    city: call.area.city,
    lang,
    now: clock(),
  });
  call.quote = q;
  call.selectedN = q.suggestedN;
  call.step = 'choose';
  call.misses = 0;
  pushInbox(call, quotesMessage(call));

  // Spoken: short sentences only. The ranges, causes and all three garages
  // are in the message on the caller's phone.
  const s = q.options[q.suggestedN - 1];
  const parts = [
    q.kind === 'fixed'
      ? say(lang, 'costFixed', { job: jobsName(call), price: s.price })
      : say(lang, 'visitNeeded', { fee: q.fee }),
    say(lang, 'sentOptions'),
    say(lang, q.where === 'workshop' ? 'offerPickup' : 'offer', { garage: s.garage, slot: s.slotText }),
  ];
  return ask(call, parts.join(' '), { newMessage: true });
}

function confirmOption(call, n) {
  call.selectedN = n;
  call.misses = 0;
  const o = call.quote.options[n - 1];
  const key = call.quote.kind === 'fixed' ? 'confirmOther' : 'confirmOtherVisit';
  return ask(call, say(call.lang, key, { garage: o.garage, rating: o.rating, slot: o.slotText, price: o.price }));
}

function newBookingId() {
  const taken = new Set([...calls.values()].map((c) => c.booking && c.booking.id));
  let id;
  do id = `CF${crypto.randomInt(1000, 10000)}`;
  while (taken.has(id));
  return id;
}

function book(call) {
  const q = call.quote;
  const o = q.options[call.selectedN - 1];
  call.booking = {
    id: newBookingId(),
    n: o.n,
    garageId: o.garageId,
    garage: o.garageEn,
    slot: o.slotTextEn,
    estimate: o.price,
    low: o.low,
    high: o.high,
    fee: q.fee,
    where: q.where,
    bookedAt: Date.now(),
  };
  end(call, 'booked');
  pushInbox(call, {
    type: 'booking',
    title: msg(call.lang, 'bookedTitle'),
    bookingId: call.booking.id,
    garage: o.garage,
    slot: o.slotText,
    area: call.area.missing ? null : call.area.name,
    where: msg(call.lang, q.where === 'workshop' ? 'pickup' : 'doorstep'),
  });
  const key = q.where === 'workshop' ? 'bookedPickup' : 'booked';
  const area = call.area.missing ? '' : pricing.spokenArea(call.area, call.lang);
  return payload(
    call,
    say(call.lang, key, { id: call.booking.id, garage: o.garage, slot: o.slotText, area, brand: config.brand }),
    { newMessage: true },
  );
}

/* ---------- understanding: rules always, Claude when switched on ---------- */

function resolveCar(fromClaude, fromRules) {
  const claudeCar = fromClaude ? rules.detectCar(rules.normalize(fromClaude), true) : null;
  // Claude hears "a Creta, not a Swift"; a known car from Claude wins over the rules.
  if (claudeCar) return claudeCar;
  if (fromRules) return fromRules;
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

// Latin spellings vary ("Nandhi", "Nandi"), so compare without h's.
const looseLatin = (t) => t.toLowerCase().replace(/h/g, '');

/**
 * The quote option whose garage the caller named, by the first word of its
 * name in any language ("நந்திக்கார் புக் பண்ணுங்க" -> Nandi Car Care). When
 * two are named ("not Kaveri, Nandi"), the last one named is the one they want.
 */
function garageNamed(text, quote) {
  const said = String(text || '');
  const saidLatin = looseLatin(said);
  let best = null;
  for (const o of quote.options) {
    const g = pricing.catalogue.garages.find((x) => x.id === o.garageId);
    if (!g) continue;
    // Generated garages list what callers may say ("anna nagar", "சாய்"); others use their first word.
    const words = g.call || Object.values(g.name).map((name) => name.split(/\s+/)[0]);
    for (const word of words) {
      if (word.length < 3) continue;
      const at = /^[a-z]/i.test(word)
        ? saidLatin.search(new RegExp(`\\b${looseLatin(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`))
        : said.lastIndexOf(word);
      if (at >= 0 && (!best || at > best.at)) best = { at, n: o.n };
    }
  }
  return best ? best.n : null;
}

function resolveArea(fromClaude, fromRules, text = '', step = '') {
  const city = cityIn(text) || cityIn(fromClaude);
  // An area we know, in the city the caller named (or no city named).
  if (fromRules && (!city || city === fromRules.city)) return fromRules;
  if (city) {
    // "Indira Nagar, Lucknow" is not Bangalore's Indiranagar: keep it as said.
    const said = fromClaude || (step === 'area' ? rules.freeTextAnswer(text) : null);
    return said ? { name: said, zone: null, city, known: false } : null;
  }
  if (!fromClaude) return null;
  return rules.detectArea(rules.normalize(fromClaude)) || { name: fromClaude, zone: null, city: null, known: false };
}

function merge(r, ai, step, text) {
  return {
    emergency: r.emergency || !!ai?.emergency,
    complaint: r.complaint || !!ai?.complaint,
    wantsHuman: r.wantsHuman || !!ai?.wantsHuman,
    repeat: step !== 'problem' && (r.repeat || !!ai?.repeat),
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
    yesNo: step === 'choose' ? (r.yesNo === 'no' ? 'no' : ai?.yesNo || r.yesNo) : null,
    change: r.change || ['change_problem', 'change_car', 'change_area'].includes(ai?.intent),
    changeWhat: { change_problem: 'problem', change_car: 'car', change_area: 'area' }[ai?.intent] || r.changeWhat,
    addProblem: ai?.intent === 'add_problem',
    goBack: r.goBack || ai?.intent === 'go_back',
    faq: ai ? (ai.intent === 'question' ? ai.faq : null) || r.faq : r.faq,
    // Either ear can spot an attempt to drag the call off topic.
    offTopic: r.offTopic || ai?.intent === 'off_topic',
    attack: r.attack,
    timeDay: step === 'choose' ? ai?.timeDay ?? r.timeDay : null,
    timePart: step === 'choose' ? ai?.timePart || r.timePart : null,
    otherTime: step === 'choose' && (r.otherTime || ai?.intent === 'other_time'),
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
  if (call.quote) call.quote = pricing.relabelQuote(call.quote, detected);
}

/**
 * The rules are enough when they are sure: a car or area they recognise, a
 * clear yes, no or garage choice, or danger. That saves about 3 seconds a turn.
 * Describing the problem always goes to Claude.
 */
function needsClaude(step, r) {
  if (r.emergency || r.complaint || r.wantsHuman) return false;
  if (step === 'car') return !r.car;
  if (step === 'area') return !r.area;
  if (step === 'city') return false; // the city list answers this
  if (step === 'choose') return !(r.yesNo || r.choice);
  return true;
}

/* ---------- one turn ---------- */

/**
 * Handle one thing the caller said. Empty text means we heard nothing.
 * `heardLang` is the language speech recognition detected, if any.
 * Returns null if the call id is unknown.
 */
/* ---------- turns that are not a plain answer ---------- */

const FAQ_PHRASE = { fee: 'faqFee', visit: 'faqVisit', final: 'faqFinal', time: 'faqTime', pickup: 'faqPickup', pay: 'faqPay', garages: 'faqGarages' };
const MAX_OFF_TOPIC = 2;
const MAX_JOBS = 3;

/** Say something, then the question we were waiting on, without losing our place. */
function sayThenAgain(call, text) {
  // At the quotes, a short "Shall I book X?" rather than reading every price again.
  const again =
    call.step === 'choose' && call.quote
      ? say(call.lang, 'askChoiceAgain', { garage: call.quote.options[call.selectedN - 1].garage })
      : call.lastQuestion;
  return payload(call, [text, again].filter(Boolean).join(' '));
}

/** Clear what depends on the problem, so a new one starts clean. */
function resetProblem(call) {
  Object.assign(call, { job: null, jobs: [], jobCodes: [], causes: null, quote: null, selectedN: null, followUps: 0, problemText: '', problemSummary: null, confidence: null });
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

  // Guardrail: only car repair and this booking. Redirect once, then support.
  if (u.offTopic && (!useful || u.attack)) {
    call.offTopic += 1;
    if (call.offTopic >= MAX_OFF_TOPIC) return handoff(call, 'off_topic');
    return sayThenAgain(call, say(lang, 'offTopic'));
  }

  // A question about how the service works: a fixed, approved answer.
  if (u.faq && !u.yesNo && !u.choice && !(call.step === 'problem' && u.jobCodes.length)) {
    call.misses = 0;
    return sayThenAgain(call, say(lang, FAQ_PHRASE[u.faq], { fee: pricing.catalogue.inspectionFee }));
  }

  // Go back one question.
  if (u.goBack && !useful) {
    call.misses = 0;
    if (call.step === 'choose' || call.step === 'city') {
      call.area = null;
      call.quote = null;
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
      if (call.quote) call.prefix = say(lang, 'updated');
    } else {
      call.jobs = [...call.jobs, newCodes[0]].slice(0, MAX_JOBS);
      if (call.quote) call.prefix = say(lang, 'addedJob', { job: pricing.jobName(newCodes[0], lang) });
    }
    call.job = call.jobs[0];
    call.jobCodes = call.jobs;
    if (call.jobs.some((c) => pricing.getJob(c).kind === 'inspect')) call.causes = call.causes || pricing.jobCauses(call.jobs.find((c) => pricing.getJob(c).kind === 'inspect'), lang) || null;
    changed = true;
  }

  // "Change the car" / "change my location" with no new value yet: ask for it.
  if (u.changeWhat === 'car' && !u.car) {
    call.car = null;
    call.quote = null;
    call.step = 'car';
    call.carAsks = 0;
    return ask(call, say(lang, 'askCarAgain'));
  }
  if (u.changeWhat === 'area' && !u.area) {
    call.area = null;
    call.quote = null;
    call.step = 'area';
    call.areaAsks = 0;
    call.cityAsked = false;
    return ask(call, say(lang, 'askAreaAgain'));
  }

  // Once quotes are out, a new car, place or problem means new quotes.
  if (call.quote && call.step === 'choose') {
    const namedGarage = garageNamed(text, call.quote);
    if (u.car && call.car && u.car.name !== call.car.name) {
      call.car = u.car;
      changed = true;
    }
    if (u.area && !namedGarage && call.area && u.area.name !== call.area.name) {
      call.area = u.area;
      call.cityAsked = false;
      changed = true;
    }
    if (changed) {
      if (!call.prefix) call.prefix = say(lang, 'updated');
      return giveQuote(call);
    }

    // A different visit time from the garage on offer.
    if (u.timeDay !== null || u.timePart || u.otherTime) {
      const o = call.quote.options[call.selectedN - 1];
      const g = pricing.catalogue.garages.find((x) => x.id === o.garageId);
      const slot = pricing.slotFor(clock(), g.leadHours, { day: u.timeDay, part: u.timePart, after: u.otherTime && u.timeDay === null && !u.timePart ? o.slot : null });
      call.misses = 0;
      if (!slot) return ask(call, say(lang, 'timeNone', { garage: o.garage, slot: o.slotText }));
      o.slot = { dayOffset: slot.dayOffset, startHour: slot.startHour };
      o.slotText = slotText(lang, slot.dayOffset, slot.startHour);
      o.slotTextEn = slotText('en', slot.dayOffset, slot.startHour);
      if (u.yesNo === 'yes') return book(call);
      return ask(call, say(lang, 'timeOk', { garage: o.garage, slot: o.slotText }));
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

async function handleTurn(callId, rawText, heardLang = null) {
  const call = getCall(callId);
  if (!call) return null;
  if (call.status !== 'in_progress') return payload(call, '');

  const text = String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  call.turns += 1;
  if (call.turns > MAX_TURNS) return handoff(call, 'turn_limit');

  if (!text) {
    call.silences += 1;
    if (call.silences >= MAX_SILENCES) return handoff(call, 'unsure');
    return payload(call, say(call.lang, 'noInput'));
  }
  call.silences = 0;

  const history = [...call.transcript];
  call.transcript.push({ who: 'caller', text, at: Date.now() });
  if (call.step === 'problem') call.problemText = `${call.problemText} ${text}`.trim().slice(0, 400);

  const r = rules.ruleUnderstand(text, call.step);
  const ai = call.useClaude && needsClaude(call.step, r)
    ? await brain.understand({
        text,
        step: call.step,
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
  if (ai?.ms) call.claudeMs.push(ai.ms);

  followLanguage(call, ai?.language || heardLang || r.language, text);
  const u = merge(r, ai, call.step, text);

  // Safety exits come before anything else.
  if (u.emergency) return handoff(call, 'emergency', u.handoffNote);
  if (u.complaint) return handoff(call, 'complaint', u.handoffNote);
  if (u.wantsHuman) return handoff(call, 'caller_asked', u.handoffNote);
  if (u.repeat && call.lastQuestion) return payload(call, call.lastQuestion);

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
      call.step = 'area';
      if (call.car.missing) return ask(call, say(call.lang, 'askAreaAgain'));
      return ask(call, say(call.lang, 'askArea', { car: pricing.spokenCar(call.car, call.lang) }));
    }

    case 'area': {
      if (!call.area) {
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
      } else {
        call.area = { ...call.area, city: NO_CITY };
      }
      return giveQuote(call);
    }

    case 'choose': {
      const q = call.quote;
      const named = garageNamed(text, q);
      const n = named || pricing.optionFor(q, u.choice)?.n || null;
      if (u.yesNo === 'yes') {
        // "Yes" books the garage the caller last heard offered. Only a named
        // choice in the same breath ("yes, the cheapest", "book Nandi") changes it.
        if (n && (named || u.choice !== 'suggested')) call.selectedN = n;
        return book(call);
      }
      if (n) return confirmOption(call, n);
      if (u.yesNo === 'no') {
        call.noCount += 1;
        if (call.noCount >= 2) {
          end(call, 'quoted');
          return payload(call, say(call.lang, 'endNoBooking', { brand: config.brand }));
        }
        call.misses = 0;
        return ask(call, say(call.lang, 'notBooked'));
      }
      const selected = q.options[call.selectedN - 1];
      return missOrAsk(call, 'askChoiceAgain', { garage: selected.garage });
    }

    default:
      return payload(call, '');
  }
}

/* ---------- public API ---------- */

function startCall({ lang, deskId, visitor } = {}) {
  const call = createCall({ lang, deskId, visitor });
  const key = call.useSarvam ? 'greetAny' : 'greet';
  return ask(call, say(call.lang, key, { brand: config.brand }));
}

function hangUp(callId) {
  const call = getCall(callId);
  if (!call) return null;
  if (call.status === 'in_progress') end(call, 'abandoned');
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

/* ---------- the service desk ---------- */

function deskList(deskId) {
  const mine = [...calls.values()].filter((c) => deskId && c.deskId === deskId).sort((a, b) => b.createdAt - a.createdAt);
  const count = (status) => mine.filter((c) => c.status === status).length;
  const finished = mine.filter((c) => c.status !== 'in_progress' && c.status !== 'abandoned');
  const booked = count('booked');
  const durations = finished.map((c) => (c.endedAt - c.createdAt) / 1000);
  return {
    stats: {
      calls: mine.length,
      live: count('in_progress'),
      booked,
      handoff: count('handoff'),
      quoted: count('quoted'),
      abandoned: count('abandoned'),
      aiResolvedPct: finished.length ? Math.round((100 * (booked + count('quoted'))) / finished.length) : null,
      avgCallSec: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
    },
    calls: mine.map(deskView),
  };
}

function deskCall(callId, deskId) {
  const call = getCall(callId);
  return call && call.deskId === deskId ? deskView(call) : null;
}

function draftFinalQuote(callId, deskId) {
  const call = getCall(callId);
  if (!call || call.deskId !== deskId || !call.booking) return null;
  return pricing.draftFinalItems(call.quote, call.quote.options[call.booking.n - 1]);
}

/** The mechanic, on site, sends the real price. The caller must approve it. */
function sendFinalQuote(callId, deskId, rawItems) {
  const call = getCall(callId);
  if (!call || call.deskId !== deskId) return { error: 'Call not found', status: 404 };
  if (!call.booking) return { error: 'This call has no booking', status: 409 };
  if (call.finalQuote && call.finalQuote.status === 'approved') return { error: 'The customer already approved a quote', status: 409 };

  const items = (Array.isArray(rawItems) ? rawItems : [])
    .slice(0, 8)
    .map((i) => ({ label: String(i?.label || '').trim().slice(0, 40), amount: Math.round(Number(i?.amount)) }))
    .filter((i) => i.label && Number.isFinite(i.amount) && i.amount >= 0 && i.amount <= 500000);
  if (!items.length) return { error: 'Add at least one line with a price', status: 400 };

  const total = items.reduce((sum, i) => sum + i.amount, 0);
  const garage = call.quote.options[call.booking.n - 1].garage;
  call.finalQuote = { items, total, status: 'pending', sentAt: Date.now() };
  pushInbox(call, {
    type: 'final_quote',
    title: msg(call.lang, 'finalTitle', { garage }),
    items,
    total,
    totalLabel: msg(call.lang, 'total'),
    note: msg(call.lang, 'finalNote', { estimate: rupees(call.booking.estimate) }),
    approveLabel: msg(call.lang, 'approve'),
    declineLabel: msg(call.lang, 'decline'),
    status: 'pending',
  });
  return { agent: deskView(call), inbox: call.inbox };
}

/** The caller approves or declines the final quote from their messages. */
function decide(callId, decision) {
  const call = getCall(callId);
  if (!call || !call.finalQuote) return { error: 'No quote to approve', status: 404 };
  if (call.finalQuote.status !== 'pending') return { agent: deskView(call), inbox: call.inbox };
  const approved = decision === 'approve';
  call.finalQuote.status = approved ? 'approved' : 'declined';
  call.finalQuote.decidedAt = Date.now();
  const card = [...call.inbox].reverse().find((m) => m.type === 'final_quote');
  if (card) card.status = call.finalQuote.status;
  const garage = call.quote.options[call.booking.n - 1].garage;
  const key = approved ? 'approved' : call.booking.fee ? 'declinedVisit' : 'declined';
  pushInbox(call, { type: 'info', tone: approved ? 'good' : 'neutral', text: msg(call.lang, key, { garage, fee: call.booking.fee }) });
  return { agent: deskView(call), inbox: call.inbox };
}

/** Someone on the desk takes a call the assistant handed over. */
function takeCall(callId, deskId) {
  const call = getCall(callId);
  if (!call || call.deskId !== deskId) return { error: 'Call not found', status: 404 };
  if (call.status !== 'handoff') return { error: 'This call was not handed over', status: 409 };
  if (!call.agentJoinedAt) call.agentJoinedAt = Date.now();
  return { agent: deskView(call) };
}

function inboxFor(callId) {
  const call = getCall(callId);
  return call ? { inbox: call.inbox, agent: deskView(call) } : null;
}

module.exports = {
  startCall,
  handleTurn,
  hangUp,
  replyText,
  deskList,
  deskCall,
  draftFinalQuote,
  sendFinalQuote,
  decide,
  takeCall,
  useBrowserVoice,
  MAX_LISTEN_SEC,
  inboxFor,
  getCall,
  setClock: (fn) => {
    clock = fn;
  },
};
