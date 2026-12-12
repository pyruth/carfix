'use strict';

/**
 * Understanding one caller turn: rules first, then the extractor (a small
 * model) only for what the rules could not cover, under a deadline. With no
 * extractor the call runs on rules alone, which is a first-class mode.
 *
 *   const u = await understand({ text, ctx, extractor, clock, timeoutMs });
 *
 * `u` lists everything heard in the turn: safety flags, a city, job codes
 * (and jobs said with "not"), the car (resolved against the app's catalog),
 * the year, a yes or no, questions, a booking intent, a slot choice. The
 * conductor decides what to do with it; nothing here commits or speaks.
 *
 * The detectors live in server/rules.js (year, service area, booking intent,
 * wheel position, the price question). This file adds only what the rules do
 * not cover: years said in words ("twenty nineteen"), a few more ways to ask to
 * move or cancel a visit, and the gates that decide where each one counts.
 */

const rules = require('../rules');
const { modelSafe } = require('./prompts');

const LANGS = ['en', 'hi', 'kn', 'ta', 'te'];

/* ---------- keyword lists (same matching rules as server/rules.js) ---------- */

const isAscii = (s) => /^[\x00-\x7f]+$/.test(s);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function makeMatcher(keyword) {
  const k = rules.normalize(keyword);
  if (!k) return () => false;
  if (isAscii(k)) {
    const re = new RegExp(`(^|[^a-z0-9])${escapeRe(k)}($|[^a-z0-9])`);
    return (norm) => re.test(norm);
  }
  return (norm) => norm.includes(k);
}

/** A matcher for a list: the first keyword found, or null. */
function makeList(keywords) {
  const items = keywords.map((raw) => ({ raw, match: makeMatcher(raw) }));
  return (norm) => {
    for (const item of items) if (item.match(norm)) return item.raw;
    return null;
  };
}

/* ---------- year ---------- */

const UNITS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const TEENS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS = { twenty: 20 };
// Said next to a number, these make it a car's year ("twenty nineteen model").
const YEAR_TAGS = new Set(['model', 'make', 'year', 'registration', 'registered']);
// Said next to a number, these make it money, a distance or a time, never a year
// ("two thousand rupees", "twenty twenty kilometres").
const NOT_YEAR_BEFORE = new Set(['rs', 'inr', 'rupees', 'price', 'cost', 'costs', 'pay', 'paid', 'charge', 'charged', 'fee', 'fees', 'rate', 'number', 'under', 'over', 'above', 'below', 'within', 'upto']);
const NOT_YEAR_AFTER = new Set([
  'rs', 'rupees', 'rupee', 'rupaye', 'rupay', 'rupya', 'rupaiya', 'bucks', 'inr', 'only',
  'km', 'kms', 'kilometer', 'kilometers', 'kilometre', 'kilometres', 'hours', 'hour', 'hrs', 'minutes', 'mins', 'min', 'kg', 'cc', 'rpm', 'litres', 'liters',
  'रुपये', 'रुपए', 'ರೂಪಾಯಿ', 'ரூபாய்', 'రూపాయలు',
]);

/**
 * A year said in words: "twenty nineteen", "two thousand nineteen", "twenty
 * twenty one". The rules read years in digits, with their own money and unit
 * checks; these are the same checks for the spoken forms. A spoken year counts
 * only when tagged ("twenty nineteen model") or when `anywhere` is set (we just
 * asked for the year, or the car is named in the same breath). Otherwise
 * "two thousand rupees is okay" would change the car's year.
 */
function spokenYear(norm, nowMs, { anywhere = false } = {}) {
  const maxYear = new Date(nowMs).getUTCFullYear() + 1;
  const words = norm.split(' ');
  const found = [];
  for (let i = 0; i < words.length; i++) {
    let year = null;
    let len = 0;
    if (words[i] === 'twenty' && words[i + 1] === 'twenty') {
      const u = UNITS[words[i + 2]];
      year = 2020 + (u || 0);
      len = u ? 3 : 2;
    } else if (words[i] === 'twenty' && (TEENS[words[i + 1]] || (words[i + 1] === 'oh' && UNITS[words[i + 2]]))) {
      year = 2000 + (TEENS[words[i + 1]] || UNITS[words[i + 2]]);
      len = TEENS[words[i + 1]] ? 2 : 3;
    } else if (words[i] === 'two' && words[i + 1] === 'thousand') {
      const next = words[i + 2] === 'and' ? i + 3 : i + 2;
      const v = TEENS[words[next]] || UNITS[words[next]] || (TENS[words[next]] ? 20 + (UNITS[words[next + 1]] || 0) : 0);
      year = 2000 + v;
      len = next - i + (TENS[words[next]] && UNITS[words[next + 1]] ? 2 : v ? 1 : 0);
    }
    if (!year) continue;
    const before = words[i - 1];
    const after = words[i + len];
    i += len - 1;
    if (NOT_YEAR_BEFORE.has(before) || NOT_YEAR_AFTER.has(after)) continue;
    const tagged = YEAR_TAGS.has(before) || YEAR_TAGS.has(after);
    if (!tagged && !anywhere) continue;
    if (year < 1980 || year > maxYear) continue;
    found.push({ year, negated: before === 'not' || before === 'no' });
  }
  // "Twenty eighteen, not twenty nineteen": the one said without "not" wins; otherwise the last one.
  const live = found.filter((f) => !f.negated);
  const pick = (live.length ? live : found).pop();
  return pick ? pick.year : null;
}

/** The car's year: digits as the rules read them, then the spoken forms. */
function detectYear(norm, nowMs, { spokenAnywhere = false } = {}) {
  const y = rules.detectYear(norm, new Date(nowMs));
  if (Number.isInteger(y)) return y;
  return spokenYear(norm, nowMs, { anywhere: spokenAnywhere });
}

/* ---------- city ---------- */

/** {city} for a place the caller says they are in, or null. The rules decide, with their location cues. */
function detectServiceArea(norm) {
  const r = rules.detectServiceArea(norm);
  return r && r.city ? r : null;
}

/* ---------- booking intent ---------- */

const findReschedule = makeList([
  'reschedule', 're schedule', 'postpone', 'prepone', 'move my visit', 'move the visit', 'move my booking', 'move the booking',
  'change the time', 'change the date', 'change my visit', 'change the visit', 'change my booking', 'change the booking',
  'another time', 'another day', 'different time', 'different day', 'some other day', 'later date', 'move it', 'shift it',
  'badalna', 'badal do', 'time badal', 'date badal', 'maathanum', 'maatranum', 'maathunga', 'maatrunga', 'maathi', 'badalisi', 'marchandi', 'marchali', 'vaayida',
  'बदलना', 'बदल दो', 'बदल दीजिए', 'समय बदल', 'तारीख बदल', 'आगे कर', 'ಬದಲಾಯಿಸ', 'ಬದಲಿಸ', 'ಮುಂದೂಡ', 'மாத்தணும்', 'மாற்றணும்', 'மாத்துங்க', 'மாற்றுங்க', 'மாற்ற வேண்டும்', 'தள்ளி வை',
  'మార్చండి', 'మార్చాలి', 'మార్చు', 'వాయిదా',
]);
const findCancel = makeList([
  'cancel', 'cancellation', 'call off', 'kainsil', 'cancel kar', 'cancel pannu', 'cancel maadi', 'cancel cheyandi',
  'कैंसिल', 'कैन्सल', 'रद्द', 'ಕ್ಯಾನ್ಸಲ್', 'ರದ್ದು', 'கேன்சல்', 'ரத்து', 'క్యాన్సిల్', 'రద్దు',
]);
const findVisitWord = makeList([
  'visit', 'booking', 'appointment', 'slot', 'mechanic coming', 'vijit', 'visit ah', 'विज़िट', 'विजिट', 'बुकिंग', 'अपॉइंटमेंट',
  'ಭೇಟಿ', 'ಬುಕಿಂಗ್', 'ವಿಸಿಟ್', 'விசிட்', 'புக்கிங்', 'வருகை', 'విజిట్', 'బుకింగ్',
]);

// An explicit request to change an existing visit, not just a visit word.
const CHANGE_WORD = /reschedule|re schedule|postpone|prepone|cancel|कैंसिल|कैंसल|कैन्सल|रद्द|ರೀಶೆಡ್ಯೂಲ್|ಕ್ಯಾನ್ಸಲ್|ರದ್ದು|ரீஷெட்யூல்|கேன்சல்|ரத்து|రీషెడ్యూల్|క్యాన్సిల్|రద్దు/;
const CONFIRM_WORD = /\bconfirm|कन्फर्म|ಕನ್ಫರ್ಮ್|கன்ஃபர்ம்|கன்பார்ம்|కన్ఫర్మ్/;

/**
 * 'reschedule' | 'cancel' | 'confirm' | null. The rules hear a plain "yes" as
 * 'confirm' (right when we asked about a visit). `strict` is the start of a
 * call, where nothing has been asked about a visit yet: a confirm then needs an
 * explicit "confirm" with a visit word ("confirm my visit tomorrow"), and a
 * move or cancel needs a change word or a visit word, so "ok I need an
 * appointment" and "the gear won't shift" are not about an existing visit.
 */
function detectBookingIntent(norm, { strict = false } = {}) {
  let intent = rules.detectBookingIntent(norm) || null;
  if (!intent) {
    if (findCancel(norm)) intent = 'cancel';
    else if (findReschedule(norm)) intent = 'reschedule';
  }
  if (!intent || !strict) return intent;
  if (intent === 'confirm') return CONFIRM_WORD.test(norm) && findVisitWord(norm) ? 'confirm' : null;
  return CHANGE_WORD.test(norm) || findVisitWord(norm) ? intent : null;
}

// "Keep it", "that's fine": the answer that leaves a visit as booked.
const findKeep = makeList([
  'keep', 'keep it', 'as it is', 'no change', 'same time', 'that is fine', 'thats fine', 'fine', 'confirm', 'confirmed', 'rakho', 'rakhiye',
  'aise hi', 'waise hi', 'ऐसे ही', 'वैसे ही', 'रखिए', 'रखो', 'ಹಾಗೆಯೇ', 'ಹಾಗೇ ಇರಲಿ', 'ಇರಲಿ', 'அப்படியே', 'இருக்கட்டும்', 'అలాగే', 'ఉంచండి',
]);

/* ---------- other small lists ---------- */

/** 'front_left', 'rear', 'left'… as the rules read it, or null. */
function detectWheelPosition(norm) {
  const p = rules.detectWheelPosition(norm);
  if (!p) return null;
  return typeof p === 'string' ? p : p.position || null;
}

// "Never mind", "I'll call later": the caller no longer wants to wait for a person.
const findStopWaiting = makeList([
  'never mind', 'nevermind', 'forget it', 'call later', "i'll call later", 'ill call later', 'call back later', 'i will call later',
  'no need', 'not needed', 'leave it', 'hang up', 'rehne do', 'chhodo', 'baad mein call', 'baad me call', 'pinne call', 'aprom call', 'apram call',
  'रहने दो', 'रहने दीजिए', 'छोड़ो', 'बाद में कॉल', 'ಬೇಡ ಬಿಡಿ', 'ಆಮೇಲೆ ಕರೆ', 'ಆಮೇಲೆ ಕಾಲ್', 'வேண்டாம் விடுங்க', 'அப்புறம் கால்', 'பிறகு அழைக்கிறேன்', 'వద్దు వదిలేయండి', 'తర్వాత కాల్',
]);

// "Speaking", "this is she": yes to "am I speaking with Priya?".
const findItsMe = makeList([
  'speaking', 'this is he', 'this is she', 'that is me', 'thats me', "that's me", 'it is me', 'its me', 'yes speaking',
  'bol raha', 'bol rahi', 'main hi', 'mai hi', 'naane', 'nanu', 'naan thaan', 'naan dhaan', 'nene', 'nenu',
  'बोल रहा', 'बोल रही', 'मैं ही', 'ಮಾತಾಡ್ತಿದ್ದೀನಿ', 'ನಾನೇ', 'நான்தான்', 'நான் தான்', 'பேசுறேன்', 'నేనే', 'మాట్లాడుతున్నాను',
]);

const NEG = /(^|\s)(not|no|dont|don t|never|nahi|nahin|mat|illa|illai|alla|kaadu|vaddu|beda|venda|vendam|vendaam|नहीं|नही|मत|ಬೇಡ|ಅಲ್ಲ|ಇಲ್ಲ|இல்ல|இல்லை|வேண்டாம்|வேணாம்|వద్దు|కాదు|లేదు)(\s|$)/;
const CANCEL_WORDS = /\b(cancel|cancellation)\b|कैंसिल|कैन्सल|रद्द|ಕ್ಯಾನ್ಸಲ್|ರದ್ದು|கேன்சல்|ரத்து|క్యాన్సిల్|రద్దు/g;

/**
 * Yes or no, read for the question that was asked. "Yes, cancel it" is a yes
 * to "shall I cancel it?" (V1's list hears "cancel" as a no), and "speaking"
 * is a yes to "am I speaking with Priya?".
 */
function yesNoFor(norm, raw, kind) {
  const question = rules.isQuestion(raw);
  if (kind === 'confirm_cancel') {
    const stripped = norm.replace(CANCEL_WORDS, ' ').replace(/\s+/g, ' ').trim();
    const answer = stripped ? rules.detectYesNo(stripped, question) : null;
    if (answer) return answer;
    if (norm !== stripped && !NEG.test(norm)) return 'yes';
    return null;
  }
  const answer = rules.detectYesNo(norm, question);
  if (answer) return answer;
  if (kind === 'identity' && findItsMe(norm) && !NEG.test(norm)) return 'yes';
  return null;
}

/* ---------- jobs said with "not" ---------- */

const NOT_BEFORE_JOB = /(^|\s)(not|no|remove|drop|skip|without|dont need|don t need|no need for|forget)(\s+(the|my|a|an|about))?\s*$/;
const NOT_AFTER_JOB = /^\s*(\S+\s+)?(not needed|no need|vendaam|vendam|venda|venam|beda|bedaa|vaddu|nahi chahiye|nahin chahiye|cancel|remove|नहीं चाहिए|नहीं|हटा|ಬೇಡ|வேண்டாம்|வேணாம்|వద్దు)(\s|$)/;

const jobKeywordLists = new Map(
  require('../pricing').catalogue.jobs.map((j) => [j.code, (j.keywords || []).map((k) => rules.normalize(k)).filter(Boolean)]),
);

/** Codes from `among` that the caller said with "not" / "remove" / "vendaam". */
function negatedJobs(norm, among) {
  const out = [];
  for (const code of among) {
    for (const k of jobKeywordLists.get(code) || []) {
      const re = isAscii(k) ? new RegExp(`(^|[^a-z0-9])${escapeRe(k)}(?=$|[^a-z0-9])`, 'g') : new RegExp(escapeRe(k), 'g');
      let hit = false;
      for (const m of norm.matchAll(re)) {
        const at = m.index + (isAscii(k) ? m[1].length : 0);
        if (NOT_BEFORE_JOB.test(norm.slice(0, at)) || NOT_AFTER_JOB.test(norm.slice(at + k.length))) hit = true;
      }
      if (hit) {
        out.push(code);
        break;
      }
    }
  }
  return out;
}

/* ---------- cars ---------- */

const STOP_WORDS = new Set(
  'it s its is a an the my car model year yes no ok okay sorry um uh hmm and also actually that this one old new petrol diesel cng manual automatic hai haan ji sir madam please its it was i have drive of from bought'.split(' '),
);

/** The car in the app's catalog for a name V1's rules or the model gave. */
function resolveCar(name, catalog) {
  if (!name) return null;
  const cars = (catalog && catalog.cars) || [];
  const norm = rules.normalize(name);
  let entry = cars.find((c) => rules.normalize(c.name) === norm || c.id === name);
  if (!entry) {
    const detected = rules.detectCar(norm, true);
    if (detected) entry = cars.find((c) => c.name === detected.name);
  }
  if (!entry) return null;
  return { id: entry.id, name: entry.name, make: entry.make || null, years: entry.years || null, segment: entry.segment || null };
}

/** A car name the caller gave that the table does not have ("1998 Contessa" → "Contessa"), or null. */
function carSaidIn(text) {
  const withoutYear = String(text || '').replace(/\b(19|20)\d\d\b/g, ' ');
  const free = rules.freeTextAnswer(withoutYear);
  if (!free) return null;
  const words = rules.normalize(free).split(' ').filter((w) => !STOP_WORDS.has(w));
  if (!words.length || words.join('').length < 3) return null;
  return free;
}

/* ---------- language ---------- */

const SCRIPTS = { hi: /[ऀ-ॿ]/, ta: /[஀-௿]/, te: /[ఀ-౿]/, kn: /[ಀ-೿]/ };
const scriptOf = (text) => Object.keys(SCRIPTS).find((id) => SCRIPTS[id].test(text)) || null;

/**
 * V1's rule: follow the caller into another language only on a real sentence
 * (four words or more) in that language's script, or when they ask for it.
 */
function followLanguage(current, detected, text, asked) {
  if (asked && LANGS.includes(asked)) return asked;
  if (!detected || !LANGS.includes(detected) || detected === current) return current;
  const script = scriptOf(text);
  if (script === current) return current;
  if (String(text).trim().split(/\s+/).filter(Boolean).length < 4) return current;
  const fits = detected === 'en' ? !script : script === detected || (detected === 'hi' && !script);
  return fits ? detected : current;
}

/* ---------- one turn, by the rules ---------- */

const BOOKING_STEPS = new Set(['problem', 'anything_else', 'visit_choice', 'keep_move_cancel', 'slot_pick', 'confirm_reschedule']);
const STRICT_BOOKING_STEPS = new Set(['problem', 'anything_else']);
// Steps where we asked for the year, so a year said in words counts on its own.
const YEAR_STEPS = new Set(['vehicle', 'what_change']);

const FAQ_PROMPT = { fee: 'faq_fee', pay: 'faq_pay', final: 'faq_final', about: 'faq_about', visit: 'faq_visit', time: 'faq_time', pickup: 'faq_visit', garages: 'faq_visit' };
const YES_NO_KINDS = new Set(['readback', 'consent', 'anything_else', 'offer_person', 'callback', 'confirm_reschedule', 'confirm_cancel', 'identity', 'emergency_check']);

/**
 * What the rules hear in one turn. ctx: {phase, catalog, nowMs, knownCodes,
 * slots (for a slot choice), lang}.
 */
function readRules(text, ctx) {
  const phase = ctx.phase || 'problem';
  const step = phase === 'vehicle' ? 'car' : phase === 'problem' ? 'problem' : 'other';
  const r = rules.ruleUnderstand(text, step);
  const norm = r.norm;
  const known = ctx.knownCodes || [];

  const jobs = (r.problems && r.problems.length ? r.problems : r.jobCodes) || [];
  const removed = negatedJobs(norm, known);
  const car = r.car ? resolveCar(r.car.name, ctx.catalog) : null;
  const year = detectYear(norm, ctx.nowMs, { spokenAnywhere: YEAR_STEPS.has(phase) || Boolean(r.car) });
  // A car named that the table does not have counts only where we asked for the car
  // (and "Kannada please" is a language, not a car).
  const carSaid = !car && phase === 'vehicle' && !jobs.length && !r.languageAsked && !r.faq && !r.offTopic ? carSaidIn(text) : null;

  const faq = r.faq ? FAQ_PROMPT[r.faq] || null : null;
  const asksPrice = !faq && r.asksPrice === true;

  return {
    text,
    norm,
    source: 'rules',
    language: r.language || null,
    languageAsked: r.languageAsked || null,
    emergency: Boolean(r.emergency),
    emergencyNegated: r.emergencyNegated === true,
    complaint: Boolean(r.complaint),
    wantsHuman: Boolean(r.wantsHuman),
    repeat: Boolean(r.repeat),
    offTopic: Boolean(r.offTopic),
    attack: Boolean(r.attack),
    frustrated: Boolean(r.frustrated),
    question: Boolean(r.question),
    city: detectServiceArea(norm),
    jobs: jobs.filter((c) => !removed.includes(c)),
    removed,
    ops: null, // job operations from the model, when it was asked
    position: detectWheelPosition(norm),
    car,
    carSaid,
    year,
    change: Boolean(r.change),
    changeWhat: r.changeWhat || null,
    addProblem: Boolean(r.addProblem),
    yesNo: YES_NO_KINDS.has(phase) ? yesNoFor(norm, text, phase) : rules.detectYesNo(norm, r.question),
    yesFromRules: true,
    faq,
    asksPrice,
    // About an existing visit: only at the start of a call (strict) or when we asked about one.
    bookingIntent: BOOKING_STEPS.has(phase) ? detectBookingIntent(norm, { strict: STRICT_BOOKING_STEPS.has(phase) }) : null,
    explicitConfirm: CONFIRM_WORD.test(norm),
    keep: Boolean(findKeep(norm)) && !NEG.test(norm),
    choice: rules.detectChoice(norm),
    stopWaiting: Boolean(findStopWaiting(norm)),
    followUp: null,
    labels: {},
    modelUsed: false,
    modelTimedOut: false,
  };
}

/** True when the rules understood the turn well enough that the model is not needed. */
function covered(u, ctx) {
  if (u.emergency || u.complaint || u.wantsHuman) return true;
  if (u.city && u.city.city !== 'bengaluru') return true;
  // A question with an approved answer, "say that again", a language request or off-topic talk: the rules have the answer.
  if ((u.faq || u.repeat || u.offTopic || u.languageAsked) && !u.carSaid) return true;
  switch (ctx.phase) {
    case 'problem':
      return u.jobs.length > 0 || Boolean(u.bookingIntent);
    case 'vehicle':
      return Boolean(u.car || u.year || u.carSaid);
    case 'what_change':
      return Boolean(u.car || u.year || u.jobs.length || u.removed.length);
    case 'visit_choice':
    case 'keep_move_cancel':
      return Boolean(u.bookingIntent || u.yesNo || u.keep);
    case 'slot_pick':
      return Boolean(u.choice || u.yesNo);
    default:
      return YES_NO_KINDS.has(ctx.phase) ? u.yesNo !== null || Boolean(u.car || u.year || u.jobs.length) : true;
  }
}

/* ---------- the model fills the remainder ---------- */

const INTENT_FAQ = { ask_fee: 'faq_fee', ask_payment: 'faq_pay', ask_price_change: 'faq_final', ask_if_robot: 'faq_about', ask_visit: 'faq_visit' };

function validYear(y, nowMs) {
  return Number.isInteger(y) && y >= 1950 && y <= new Date(nowMs).getUTCFullYear() + 1 ? y : null;
}

/**
 * Add what the model heard to what the rules heard. The rules' safety flags
 * and a rules "no" always stand; the model can add a flag but never remove
 * one, and its "yes" is marked so a commit question can refuse it.
 */
function merge(u, m, ctx) {
  const out = { ...u, source: 'rules+model', modelUsed: true };
  const intents = new Set(m.intents || []);
  out.emergency = u.emergency || intents.has('emergency');
  out.complaint = u.complaint || intents.has('complaint');
  out.wantsHuman = u.wantsHuman || intents.has('wants_human');
  out.repeat = u.repeat || intents.has('repeat');
  out.offTopic = u.offTopic || intents.has('off_topic');
  out.stopWaiting = u.stopWaiting || intents.has('never_mind');
  if (!u.city) {
    if (intents.has('other_city')) out.city = { city: 'other' };
    else if (intents.has('in_bengaluru')) out.city = { city: 'bengaluru' };
  }
  if (!u.bookingIntent) {
    out.bookingIntent = intents.has('cancel') ? 'cancel' : intents.has('reschedule') ? 'reschedule' : intents.has('keep_visit') && ctx.phase !== 'problem' ? 'confirm' : null;
  }
  if (!u.faq) {
    const faq = [...intents].map((i) => INTENT_FAQ[i]).find(Boolean);
    if (faq) out.faq = faq;
  }
  out.asksPrice = !out.faq && (u.asksPrice || intents.has('ask_price'));
  if (intents.has('add_problem')) out.addProblem = true;
  if (intents.has('correct_problem') || intents.has('correct_car') || intents.has('correct_year')) out.change = true;

  // Jobs: the model was asked because the rules did not cover the turn, so its operations stand.
  const ops = (m.ops || []).filter((op) => ['add', 'replace', 'remove'].includes(op.op));
  if (ops.length) {
    out.ops = ops;
    for (const op of ops) if (op.label) out.labels[op.jobCode] = op.label;
  }

  if (!u.car && m.car) {
    const car = resolveCar(m.car, ctx.catalog);
    if (car) out.car = car;
    else if (!out.carSaid && (ctx.phase === 'vehicle' || ctx.phase === 'problem')) out.carSaid = m.car;
  }
  if (!u.year) out.year = validYear(m.year, ctx.nowMs);
  if (u.yesNo === null && m.answer) {
    out.yesNo = m.answer;
    out.yesFromRules = false;
  }
  if (m.followUp && modelSafe(m.followUp)) out.followUp = m.followUp;
  if (m.language && LANGS.includes(m.language)) out.modelLanguage = m.language;
  return out;
}

/**
 * Rules, then (if they did not cover the turn and an extractor exists) the
 * model, with a deadline. A late or failed model reply is dropped: the turn
 * carries on with the rules.
 */
async function understand({ text, ctx, extractor = null, clock, timeoutMs = 2000, history = [], known = {} }) {
  const u = readRules(text, ctx);
  if (!extractor || covered(u, ctx)) return u;

  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  let timedOut = false;
  const deadline = new Promise((resolve) => {
    timer = clock.setTimeout(() => {
      timedOut = true;
      if (ac) ac.abort();
      resolve(null);
    }, timeoutMs);
  });
  let m = null;
  try {
    m = await Promise.race([
      Promise.resolve()
        .then(() => extractor.extract({ text, lang: ctx.lang, phase: ctx.phase, history, known }, { signal: ac ? ac.signal : undefined }))
        .catch(() => null),
      deadline,
    ]);
  } finally {
    clock.clearTimeout(timer);
  }
  if (!m) return { ...u, modelTimedOut: timedOut, modelFailed: !timedOut };
  return merge(u, m, ctx);
}

module.exports = {
  understand,
  readRules,
  covered,
  merge,
  makeList,
  detectYear,
  spokenYear,
  detectServiceArea,
  detectBookingIntent,
  detectWheelPosition,
  negatedJobs,
  resolveCar,
  carSaidIn,
  yesNoFor,
  followLanguage,
  findStopWaiting,
  findKeep,
};
