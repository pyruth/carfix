'use strict';

/**
 * Rule-based understanding: known words in English, Hindi (both scripts),
 * Kannada, Tamil and Telugu.
 *
 * Two jobs:
 *   1. The whole call works without an AI key (the backup brain).
 *   2. A safety net that always runs, even when Claude is on: an emergency
 *      heard by the rules always transfers, and a clear "no" heard by the
 *      rules can never be turned into a booking.
 */

const { catalogue } = require('./pricing');

/** Lower-case, unify Unicode forms and drop punctuation so matching is stable. */
function normalize(text) {
  return String(text || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[​‌‍﻿]/g, '') // zero-width characters vary between speech engines
    .replace(/़/g, '') // Devanagari nukta: "आवाज़" and "आवाज" should match
    .replace(/ँ/g, 'ं') // chandrabindu -> anusvara: "हाँ" and "हां" should match
    .replace(/[.,!?;:"'()[\]{}।॥|\-–—_/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const isAscii = (s) => /^[\x00-\x7f]+$/.test(s);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * One keyword matcher. Latin keywords match whole words ("ac" must not match
 * "accident"). Indic keywords match inside words, because Kannada, Tamil and
 * Telugu attach endings ("ಬ್ರೇಕ್‌ನಲ್ಲಿ" = "in the brake").
 */
function makeMatcher(keyword) {
  const k = normalize(keyword);
  if (!k) return () => false;
  if (isAscii(k)) {
    const re = new RegExp(`(^|[^a-z0-9])${escapeRe(k)}($|[^a-z0-9])`);
    return (norm) => re.test(norm);
  }
  return (norm) => norm.includes(k);
}

function makeList(keywords) {
  const items = keywords.map((raw) => ({ raw, match: makeMatcher(raw) }));
  return (norm) => {
    for (const item of items) if (item.match(norm)) return item.raw;
    return null;
  };
}

/* ---------- language, from the script the text is written in ---------- */

function detectScript(text) {
  if (/[ಀ-೿]/.test(text)) return 'kn';
  if (/[஀-௿]/.test(text)) return 'ta';
  if (/[ఀ-౿]/.test(text)) return 'te';
  if (/[ऀ-ॿ]/.test(text)) return 'hi';
  return null; // Latin letters: English, or Hindi typed in English letters
}

/* ---------- jobs, cars, areas ---------- */

// Catalogue order matters: specific jobs come before general ones.
const jobMatchers = catalogue.jobs
  .filter((j) => j.keywords.length)
  .map((j) => ({ code: j.code, find: makeList(j.keywords) }));

function detectJob(norm) {
  for (const m of jobMatchers) if (m.find(norm)) return m.code;
  return null;
}

// "AC is not cooling and the brakes squeak": split at "and"/commas and find a
// job in each part, so both problems go into the same visit. Within one part,
// only the first (most specific) job counts, so "AC service" stays one job.
const CLAUSE_SPLIT = /[,;.!?।]|\s(?:and also|and|also|plus|aur|और|bhi|ಮತ್ತು|ಹಾಗೂ|மற்றும்|அப்புறம்|మరియు|ఇంకా)\s/i;
function detectJobs(text) {
  const codes = [];
  for (const part of String(text || '').split(CLAUSE_SPLIT)) {
    const code = detectJob(normalize(part));
    if (code && !codes.includes(code)) codes.push(code);
  }
  return codes.slice(0, 3);
}

const carMatchers = catalogue.cars.map((c) => ({
  car: c,
  strong: makeList(c.aliases || []),
  weak: makeList(c.weakAliases || []),
}));

/** allowWeak: only right after "which car?", so "city" means Honda City. */
// "a Creta, not a Swift" / "Swift nahi, Creta": the car said with "not" is not the one.
const NOT_BEFORE = /(^|\s)(not|no)\s+(a\s+|an\s+|the\s+)?$/;
const NOT_AFTER = /^\s*(nahi|nahin|illa|illai|alla|kaadu|नहीं|ಅಲ್ಲ|இல்ல|இல்லை|కాదు)(\s|$)/;
function negated(norm, car) {
  for (const alias of car.aliases || []) {
    const a = normalize(alias);
    const at = a ? norm.indexOf(a) : -1;
    if (at < 0) continue;
    if (NOT_BEFORE.test(norm.slice(0, at)) || NOT_AFTER.test(norm.slice(at + a.length))) return true;
  }
  return false;
}

/** Every place a car's name is said, as [{at, end}] in the normalized text. */
function mentions(norm, car, allowWeak) {
  const spans = [];
  for (const alias of [...(car.aliases || []), ...(allowWeak ? car.weakAliases || [] : [])]) {
    const a = normalize(alias);
    if (!a) continue;
    if (isAscii(a)) {
      const re = new RegExp(`(^|[^a-z0-9])(${escapeRe(a)})(?=$|[^a-z0-9])`, 'g');
      for (const hit of norm.matchAll(re)) {
        const at = hit.index + hit[1].length;
        spans.push({ at, end: at + a.length });
      }
    } else {
      for (let at = norm.indexOf(a); at >= 0; at = norm.indexOf(a, at + 1)) spans.push({ at, end: at + a.length });
    }
  }
  return spans;
}

/**
 * Two cars named ("I have a Swift and a Creta, it's the Creta"; "Swift, sorry,
 * Creta"): the one said last, marked unsure so Claude is asked too. A name
 * inside a longer one ("Swift" in "Swift Dzire") is not a second car.
 */
function lastNamedCar(norm, cands, allowWeak) {
  const spans = new Map(cands.map((x) => [x, mentions(norm, x.car, allowWeak)]));
  const all = [...spans.values()].flat();
  const inside = (s) => all.some((o) => o.at <= s.at && o.end >= s.end && o.end - o.at > s.end - s.at);
  const own = new Map(cands.map((x) => [x, spans.get(x).filter((s) => !inside(s))]));
  const real = cands.filter((x) => own.get(x).length);
  if (real.length < 2) return { m: real[0] || cands[0], unsure: false };
  const lastAt = (x) => Math.max(...own.get(x).map((s) => s.at));
  return { m: real.reduce((a, b) => (lastAt(b) > lastAt(a) ? b : a)), unsure: true };
}

function detectCar(norm, allowWeak = false) {
  const found = carMatchers.filter((m) => m.strong(norm) || (allowWeak && m.weak(norm)));
  if (!found.length) return null;
  const live = found.filter((x) => !negated(norm, x.car));
  if (live.length > 1) {
    const { m, unsure } = lastNamedCar(norm, live, allowWeak);
    return { name: m.car.name, segment: m.car.segment, known: true, ...(unsure ? { unsure } : {}) };
  }
  let m = live[0];
  // Only the car they said "not" to was clear: look again for the one they meant.
  if (!m) m = carMatchers.find((x) => (x.strong(norm) || x.weak(norm)) && !negated(norm, x.car));
  if (!m) return null;
  return { name: m.car.name, segment: m.car.segment, known: true };
}

const areaMatchers = catalogue.areas.map((a) => ({ area: a, find: makeList(a.aliases) }));

function detectArea(norm) {
  for (const m of areaMatchers) if (m.find(norm)) return { name: m.area.name, zone: m.area.zone, city: m.area.city, known: true };
  return null;
}

const cityMatchers = (catalogue.cities || []).map((c) => ({ id: c.id, find: makeList(c.aliases) }));

/** The city we have partner garages in, if the caller named one ("Andheri, Mumbai"). */
function detectCity(norm) {
  for (const m of cityMatchers) if (m.find(norm)) return m.id;
  return null;
}

/* ---------- safety and call control ---------- */

// Danger in any part of the call.
const findEmergency = makeList([
  'accident', 'crash', 'crashed', 'collision', 'fire', 'on fire', 'burning', 'fuel leak', 'petrol leak',
  'diesel leak', 'petrol smell', 'fuel smell', 'gas smell', 'brake fail', 'brakes fail', 'brake failed',
  'brakes failed', 'brake failure', 'injured', 'hurt',
  'एक्सीडेंट', 'दुर्घटना', 'आग लग', 'ब्रेक फेल', 'पेट्रोल लीक',
  'ಅಪಘಾತ', 'ಆಕ್ಸಿಡೆಂಟ್', 'ಬೆಂಕಿ', 'ಬ್ರೇಕ್ ಫೇಲ್',
  'விபத்து', 'ஆக்சிடென்ட்', 'ஆக்ஸிடென்ட்', 'தீ பிடி', 'தீப்பிடி', 'தீ பற்றி', 'நெருப்பு', 'பிரேக் ஃபெயில்',
  'ప్రమాదం', 'యాక్సిడెంట్', 'మంటలు', 'నిప్పు', 'బ్రేక్ ఫెయిల్',
]);

// Stranded on the road. Not checked while asking for the area, where
// "near the highway" is an address, not an emergency.
const findStranded = makeList([
  'breakdown', 'break down', 'broke down', 'broken down', 'towing', 'tow', 'stranded', 'highway',
  'middle of the road', 'emergency', 'beech raste', 'band pad',
  'ब्रेकडाउन', 'ब्रेक डाउन', 'बंद पड', 'बीच रास्ते', 'हाईवे', 'टोइंग', 'इमरजेंसी',
  'ಬ್ರೇಕ್ಡೌನ್', 'ಬ್ರೇಕ್ ಡೌನ್', 'ಹೈವೇ', 'ತುರ್ತು', 'ಟೋಯಿಂಗ್', 'ರಸ್ತೆ ಮಧ್ಯ',
  'பிரேக்டவுன்', 'பிரேக் டவுன்', 'நடுரோட்டில்', 'நடு ரோட்டில்', 'ஹைவே', 'அவசரம்', 'டோயிங்',
  'బ్రేక్‌డౌన్', 'బ్రేక్ డౌన్', 'హైవే', 'అత్యవసరం', 'టోయింగ్', 'రోడ్డు మధ్యలో',
]);

// "The brakes are not working" in each language: brakes plus a failure word.
const BRAKES_GONE = [
  /(^|\s)(brakes?|breaks?)\s.*\b(not working|not work|nahi|nahin|na lag|fail|failed|failing|gone|stopped working|not holding)\b/,
  /ब्रेक.*(नहीं लग|नही लग|काम नहीं|काम नही|फेल)/,
  /ಬ್ರೇಕ್.*(ಕೆಲಸ ಮಾಡುತ್ತಿಲ್ಲ|ಕೆಲಸ ಮಾಡ್ತಿಲ್ಲ|ಬೀಳುತ್ತಿಲ್ಲ|ಬೀಳ್ತಿಲ್ಲ|ಹಿಡಿಯುತ್ತಿಲ್ಲ|ಫೇಲ್)/,
  /பிரேக்.*(பிடிக்கல|பிடிக்கவில்லை|வேலை செய்யல|வேலை செய்யவில்லை|ஃபெயில்)/,
  /బ్రేక్.*(పడటం లేదు|పడట్లేదు|పనిచేయడం లేదు|పని చేయడం లేదు|ఫెయిల్)/,
];

const findHuman = makeList([
  'agent', 'human', 'real person', 'executive', 'customer care', 'representative', 'operator',
  'talk to a person', 'speak to a person', 'speak with a person', 'talk to someone', 'speak to someone', 'speak with someone',
  'talk with someone', 'transfer me', 'connect me to',
  'kisi se baat', 'insaan', 'aadmi se',
  'एजेंट', 'इंसान', 'आदमी से', 'किसी से बात', 'कस्टमर केयर',
  'ಏಜೆಂಟ್', 'ಮನುಷ್ಯ', 'ಯಾರಾದರೂ', 'ಕಸ್ಟಮರ್ ಕೇರ್',
  'ஏஜென்ட்', 'ஏஜெண்ட்', 'ஆளிடம்', 'மனிதர்', 'யாராவது', 'கஸ்டமர் கேர்',
  'ఏజెంట్', 'మనిషి', 'ఎవరితోనైనా', 'కస్టమర్ కేర్',
]);

const findComplaint = makeList([
  'complaint', 'complain', 'complaining', 'refund', 'overcharged', 'over charged', 'cheated', 'damaged my',
  'not fixed', 'still not fixed', 'bad service', 'worst service', 'shikayat',
  'never showed up', 'never came', 'did not come', "didn't come", 'didnt come', 'did not turn up', "didn't turn up", 'didnt turn up',
  'no show', 'not shown up', 'mechanic nahi aaya', 'koi nahi aaya', 'मैकेनिक नहीं आया', 'कोई नहीं आया',
  'ಮೆಕ್ಯಾನಿಕ್ ಬರಲಿಲ್ಲ', 'ಯಾರೂ ಬರಲಿಲ್ಲ', 'மெக்கானிக் வரல', 'மெக்கானிக் வரவில்லை', 'யாரும் வரல', 'మెకానిక్ రాలేదు', 'ఎవరూ రాలేదు',
  'शिकायत', 'रिफंड', 'ज़्यादा पैसे', 'ज्यादा पैसे',
  'ಕಂಪ್ಲೇಂಟ್', 'ದೂರು', 'ರಿಫಂಡ್',
  'புகார்', 'கம்ப்ளைன்ட்', 'ரீஃபண்ட்',
  'ఫిర్యాదు', 'కంప్లైంట్', 'రీఫండ్',
]);

const findRepeat = makeList([
  'repeat', 'again', 'once more', 'say that again', 'come again', 'what did you say', "didn't hear", 'didnt hear', "didn't catch", 'didnt catch',
  'phir se', 'fir se', 'dobara', 'kya bola', 'kya kaha', 'sunai nahi',
  'फिर से', 'दोबारा', 'क्या बोला', 'क्या कहा', 'सुनाई नहीं',
  'ಮತ್ತೊಮ್ಮೆ', 'ಮತ್ತೆ ಹೇಳಿ', 'ಇನ್ನೊಮ್ಮೆ', 'ಇನ್ನೊಂದ್ಸಲ', 'ಇನ್ನೊಂದು ಸಲ', 'ಏನು ಹೇಳಿದ್ರಿ', 'ಕೇಳಿಸಲಿಲ್ಲ', 'innondsala', 'innomme',
  'மறுபடி', 'திரும்ப', 'இன்னொரு தடவை', 'என்ன சொன்னீங்க', 'கேக்கல', 'கேட்கல',
  'మళ్ళీ', 'మళ్లీ', 'ఇంకోసారి', 'ఏమన్నారు', 'వినపడలేదు', 'వినిపించలేదు',
]);

/* ---------- choosing a garage ---------- */

const findCheapest = makeList([
  'cheapest', 'cheap', 'cheaper', 'lowest', 'low price', 'low cost', 'budget', 'least', 'sasta', 'saste',
  'सस्ता', 'सस्ते', 'सबसे कम', 'ಕಡಿಮೆ', 'ಕಮ್ಮಿ', 'ಅಗ್ಗ', 'குறைந்த', 'கம்மி', 'மலிவு', 'తక్కువ', 'చవక', 'చౌక',
  'kammi', 'kadime', 'kuraindha', 'kuraintha', 'takkuva', 'chavaka',
]);
const findBestRated = makeList([
  'best', 'best rated', 'rated', 'rating', 'ratings', 'top rated', 'highest', 'reviews',
  'रेटिंग', 'अच्छी रेटिंग', 'ಉತ್ತಮ', 'ರೇಟಿಂಗ್', 'சிறந்த', 'ரேட்டிங்', 'మంచి రేటింగ్', 'రేటింగ్',
]);
const findEarliest = makeList([
  'earliest', 'early', 'soonest', 'soon', 'fastest', 'quickest', 'quick', 'asap', 'today', 'right now',
  'jaldi', 'abhi', 'aaj', 'जल्दी', 'अभी', 'आज', 'ಬೇಗ', 'ಇವತ್ತು', 'ಇಂದು', 'ಈಗಲೇ',
  'சீக்கிரம்', 'இன்று', 'இன்னைக்கு', 'இப்போ', 'త్వరగా', 'ఈరోజు', 'ఇవాళ', 'ఇప్పుడే',
  'bega', 'beega', 'seekiram', 'sikkiram', 'tvaraga', 'twaraga',
]);

const findOrdinal = [
  makeList(['first', '1st', 'pehla', 'pahla', 'पहला', 'पहले', 'ಮೊದಲ', 'முதல்', 'మొదటి']),
  makeList(['second', '2nd', 'dusra', 'doosra', 'दूसरा', 'दूसरे', 'ಎರಡನೇ', 'இரண்டாவது', 'ரெண்டாவது', 'రెండవ', 'రెండో']),
  makeList(['third', '3rd', 'teesra', 'तीसरा', 'तीसरे', 'ಮೂರನೇ', 'மூன்றாவது', 'மூணாவது', 'మూడవ', 'మూడో']),
];
const NUMBER_WORDS = [
  ['1', 'one', 'ek', 'एक', 'ಒಂದು', 'ஒன்று', 'ஒண்ணு', 'ఒకటి'],
  ['2', 'two', 'do', 'दो', 'ಎರಡು', 'இரண்டு', 'ரெண்டு', 'రెండు'],
  ['3', 'three', 'teen', 'तीन', 'ಮೂರು', 'மூன்று', 'மூணு', 'మూడు'],
];

// "Abhi nahi" / "not now": a no, not a vote for the earliest garage.
const NOT_NOW = /(^|\s)(not now|not today|abhi nahi|abhi nahin|aaj nahi|अभी नहीं|अभी नही|आज नहीं|ಈಗ ಬೇಡ|ಇವತ್ತು ಬೇಡ|இப்போ வேண்டாம்|இன்னைக்கு வேண்டாம்|ఇప్పుడు వద్దు|ఈరోజు వద్దు)(?=\s|$)/g;

function detectChoice(rawNorm) {
  const norm = rawNorm.replace(NOT_NOW, ' ').trim();
  const tags = [
    findCheapest(norm) && 'cheapest',
    findBestRated(norm) && 'best_rated',
    findEarliest(norm) && 'earliest',
  ].filter(Boolean);
  if (tags.length === 1) return tags[0];
  if (tags.length > 1) return null; // named more than one: ask again

  const ordinals = findOrdinal.map((find) => !!find(norm));
  if (ordinals.filter(Boolean).length === 1) return `option_${ordinals.indexOf(true) + 1}`; // position on the quotes card

  // Bare numbers ("two") only in a short reply, so "that one" is not option 1.
  const words = norm.split(' ');
  if (words.length > 3) return null;
  const hits = NUMBER_WORDS.map((list) => words.some((w) => list.includes(w)));
  return hits.filter(Boolean).length === 1 ? `option_${hits.indexOf(true) + 1}` : null;
}

/* ---------- yes / no ---------- */

// Phrases that contain "no" but mean "that's fine".
const NOT_A_REFUSAL = [
  'no problem', 'no issue', 'no issues', 'no worries', 'koi baat nahi', 'koi dikkat nahi', 'koi problem nahi',
  'कोई बात नहीं', 'कोई दिक्कत नहीं', 'कोई प्रॉब्लम नहीं', 'ಪರವಾಗಿಲ್ಲ', 'பரவாயில்லை', 'పర్వాలేదు',
].map(normalize);

// Precision matters more than recall: a question must never be heard as
// "yes". Short words are matched as whole words, because they hide inside
// longer ones ("हां" inside "कहां").
const findNo = makeList([
  'no', 'nope', 'not now', "don't", 'dont', 'do not', 'cancel', 'nahi', 'nahin', 'mat', 'rehne do',
  'नहीं', 'नही', 'कैंसिल', 'रहने दो', 'रहने दीजिए',
  'ಬೇಡ', 'ಕ್ಯಾನ್ಸಲ್', 'வேண்டாம்', 'வேணாம்', 'இல்லை', 'கேன்சல்', 'వద్దు', 'క్యాన్సిల్',
  // the same, written in English letters
  'venda', 'vendam', 'venaam', 'beda', 'bedaa', 'vaddu', 'illa', 'illai', 'ledu', 'nako',
]);
const NO_WORDS = new Set(['मत', 'नो', 'ಇಲ್ಲ', 'ಇಲ್ಲಾ', 'ನೋ', 'இல்ல', 'நோ', 'లేదు', 'నో']);

const findYes = makeList([
  'yes', 'yeah', 'yep', 'ya', 'ok', 'okay', 'sure', 'confirm', 'confirmed', 'book it', 'please book', 'go ahead',
  'haan', 'han', 'ha', 'ji', 'theek', 'thik', 'kar do', 'bhej do', 'book karo', 'book kar do',
  'ठीक है', 'बुक कर', 'भेज दो', 'भेज दीजिए', 'कर दो', 'कर दीजिए',
  'ಹೌದು', 'ಬುಕ್ ಮಾಡಿ', 'ಕಳುಹಿಸಿ', 'ಕಳಿಸಿ', 'ಮಾಡಿ',
  'ஆமா', 'ஆமாம்', 'புக் பண்ண', 'புக் செய்', 'அனுப்புங்க', 'பண்ணுங்க',
  'అవును', 'బుక్ చేయండి', 'చేయండి', 'పంపండి',
  // the same, written in English letters
  'aama', 'aamaa', 'aam', 'aamam', 'amam', 'haa', 'haanji', 'howdu', 'houdu', 'houdu', 'avunu', 'avnu', 'sari', 'seri', 'sare', 'theek hai', 'thik hai',
]);
const YES_WORDS = new Set([
  'हां', 'हा', 'जी', 'हांजी', 'ठीक', 'यस', 'ओके',
  'ಸರಿ', 'ಓಕೆ', 'ಯೆಸ್', 'ஆம்', 'சரி', 'ஓகே', 'எஸ்', 'సరే', 'ఓకే', 'ఎస్',
]);

// "Book the second one", "book that": a yes, but only when it is not a question
// ("which one should I book?").
const findBook = makeList(['book', 'buk', 'बुक', 'ಬುಕ್', 'புக்', 'బుక్']);
const NEGATION = /(^|\s)(not|no|dont|never|nahi|nahin|mat|illa|illai|alla|kaadu|vaddu|beda|venda|नहीं|नही|मत|ಬೇಡ|ಅಲ್ಲ|ಇಲ್ಲ|இல்ல|இல்லை|வேண்டாம்|வேணாம்|వద్దు|కాదు|లేదు)(\s|$)/;
const QUESTION_START = /^(which|what|whats|should|can|could|shall|will|would|do|does|is|are|how|why|when|where|who|kya|kaun|kaunsa|kitna|kab|kyun|क्या|कौन|कौनसा|कितना|कब|क्यों|ಯಾವ|ಏನು|ಯಾರು|ಯಾಕೆ|ಎಷ್ಟು|எந்த|என்ன|யார்|ஏன்|எவ்வளவு|ఏ|ఏమి|ఎవరు|ఎందుకు|ఎంత)(\s|$)/;

/** A question: ends with "?" or its last sentence starts with a question word. */
function isQuestion(text) {
  const raw = String(text || '').trim();
  if (/[?？]$/.test(raw)) return true;
  const last = raw.split(/[.?!।]/).map((s) => s.trim()).filter(Boolean).pop() || '';
  return QUESTION_START.test(normalize(last));
}

function detectYesNo(norm, question = false) {
  let text = ` ${norm} `;
  for (const phrase of NOT_A_REFUSAL) text = text.split(` ${phrase} `).join(' ');
  text = text.trim();
  const words = text.split(' ');
  // A refusal always wins, so we never book by mistake.
  if (findNo(text) || words.some((w) => NO_WORDS.has(w))) return 'no';
  if (findYes(text) || words.some((w) => YES_WORDS.has(w))) return 'yes';
  // "Not Kaveri, book Nandi": with a "not" in it, check the garage before booking.
  if (!question && findBook(text) && !NEGATION.test(text)) return 'yes';
  return null;
}

/* ---------- a car or area we do not know ---------- */

const NON_ANSWERS = makeList([
  "don't know", 'dont know', 'not sure', 'what', 'sorry', 'pardon', 'pata nahi', 'maloom nahi',
  'wait', 'hold on', 'one second', 'one minute', 'ek minute', 'ruko', 'hello', 'are you', 'who are', 'who is', 'is this', 'can you',
  'रुको', 'एक मिनट', 'हैलो', 'ಒಂದು ನಿಮಿಷ', 'ಹಲೋ', 'ஒரு நிமிஷம்', 'ஹலோ', 'ఒక్క నిమిషం', 'హలో',
  'पता नहीं', 'मालूम नहीं', 'ಗೊತ್ತಿಲ್ಲ', 'தெரியல', 'தெரியாது', 'తెలియదు',
]);

const FILLERS = [
  /^(i am|i'm|im|we are|i live|i stay|it is|its|it's|my car is|i have|i drive|this is|it's a|its a)\s+/,
  /^(in|at|a|an|the|near)\s+/,
  /^(मैं|मेरी गाडी|मेरी कार|मेरे पास|हमारी गाडी)\s+/,
  /\s+(में हूं|में रहता हूं|में रहती हूं|में|है|हूं|से)$/,
  /^(ನಾನು|ನನ್ನ ಕಾರು|ನನ್ನ ಕಾರ್)\s+/,
  /\s+(ಇದ್ದೀನಿ|ಇದ್ದೇನೆ|ಇದೆ)$/,
  /^(நான்|என் கார்|என்னோட கார்)\s+/,
  /\s+(இருக்கேன்|இருக்கிறேன்|இருக்கு|தான்)$/,
  /^(నేను|నా కారు)\s+/,
  /\s+(ఉన్నాను|ఉంది|లో)$/,
];

/**
 * A car model or locality we do not have in the catalogue, tidied for the job
 * card ("I am in Kengeri" -> "Kengeri"). Null when it does not look like an
 * answer ("I don't know", a long sentence).
 */
function freeTextAnswer(text) {
  const norm = normalize(text);
  if (!norm || NON_ANSWERS(norm) || isQuestion(text) || norm.split(' ').length > 5) return null;
  let out = norm;
  for (let pass = 0; pass < 2; pass++) for (const re of FILLERS) out = out.replace(re, '').trim();
  out = out.slice(0, 40).trim();
  if (!out) return null;
  if (!isAscii(out)) return out;
  // Keep the caller's own spelling for "BMW X1", "MG ZS"; capitalise the rest.
  const said = new Map(String(text).split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => [w.toLowerCase(), w]));
  return out
    .split(' ')
    .map((w) => {
      const orig = said.get(w) || '';
      return /[A-Z].*[A-Z]|[A-Za-z]\d|\d[A-Za-z]/.test(orig) ? orig : w.replace(/^[a-z]/, (c) => c.toUpperCase());
    })
    .join(' ');
}

/* ---------- asking for a language ---------- */

const LANGUAGE_NAMES = [
  ['en', makeList(['english', 'angrezi', 'इंग्लिश', 'अंग्रेज़ी', 'अंग्रेजी', 'ಇಂಗ್ಲಿಷ್', 'ஆங்கிலம்', 'இங்கிலீஷ்', 'ఇంగ్లీష్', 'ఇంగ్లిష్'])],
  ['hi', makeList(['hindi', 'हिंदी', 'हिन्दी', 'ಹಿಂದಿ', 'ஹிந்தி', 'இந்தி', 'హిందీ'])],
  ['kn', makeList(['kannada', 'कन्नड़', 'कन्नड', 'ಕನ್ನಡ', 'கன்னடம்', 'కన్నడ'])],
  ['ta', makeList(['tamil', 'तमिल', 'ತಮಿಳು', 'ತಮಿಳ', 'தமிழ்', 'தமிழ', 'తమిళం', 'తమిళ'])],
  ['te', makeList(['telugu', 'तेलुगु', 'ತೆಲುಗು', 'தெலுங்கு', 'తెలుగు'])],
];

/** The one language the caller named ("in English please"), or null. */
function detectLanguageAsked(norm) {
  const named = LANGUAGE_NAMES.filter(([, find]) => find(norm)).map(([id]) => id);
  return named.length === 1 ? named[0] : null;
}

/* ---------- changing your mind, questions, off-topic, times ---------- */

// "Actually it's the brakes", "change the car", "galat bola".
const findChange = makeList([
  'change', 'actually', 'no wait', 'not that', 'wrong', 'instead', 'galat', 'badal', 'badlo', 'badalna',
  'maatru', 'maathu', 'badalisi', 'maarchu', 'maarchandi', 'maathunga', 'maatrunga',
  'बदल', 'गलत', 'ಬದಲಾಯಿಸಿ', 'ಬದಲಿಸಿ', 'ಬದಲಾವಣೆ', 'ತಪ್ಪು', 'மாத்து', 'மாற்று', 'மாத்தணும்', 'மாத்துங்க', 'தப்பு', 'మార్చు', 'మార్చండి', 'తప్పు',
]);
const findProblemWord = makeList(['problem', 'issue', 'complaint is', 'dikkat', 'samasya', 'pareshani', 'दिक्कत', 'समस्या', 'ಸಮಸ್ಯೆ', 'ಪ್ರಾಬ್ಲಮ್', 'பிரச்சனை', 'பிராப்ளம்', 'సమస్య', 'ప్రాబ్లమ్']);
const findCarWord = makeList(['car model', 'the car', 'my car is', 'gaadi', 'model', 'गाड़ी', 'गाडी', 'मॉडल', 'ಕಾರು', 'ಮಾಡೆಲ್', 'கார்', 'மாடல்', 'కారు', 'మోడల్']);
const findAreaWord = makeList(['location', 'area', 'address', 'place', 'city', 'jagah', 'ilaka', 'इलाका', 'जगह', 'शहर', 'ಏರಿಯಾ', 'ಜಾಗ', 'ಊರು', 'ஏரியா', 'இடம்', 'ஊர்', 'ఏరియా', 'ప్రదేశం', 'ఊరు']);
const findBack = makeList(['go back', 'previous', 'back to', 'pichhe', 'peeche', 'pichle', 'पीछे', 'ಹಿಂದೆ', 'ಹಿಂದಕ್ಕೆ', 'பின்னாடி', 'முன்னாடி கேள்வி', 'వెనక్కి']);

// "Oil change", "change the battery", "something is wrong with the brakes":
// these describe a problem, not a correction, so they never count as a change of mind.
const PART = '(?:engine\\s+)?oil|gear\\s+oil|brake\\s+(?:oil|fluid|pads?)|coolant|(?:air\\s+|oil\\s+|ac\\s+)?filters?|tyres?|tires?|wheels?|battery|gears?|clutch(?:\\s+plate)?|wipers?|bulbs?|spark\\s+plugs?';
const NOT_A_CHANGE = [
  new RegExp(`(^|\\s)(?:${PART})\\s+chang(?:e|ed|es|ing)(?=\\s|$)`, 'g'),
  new RegExp(`(^|\\s)chang(?:e|ing)\\s+(?:the\\s+|my\\s+|a\\s+)?(?:${PART})(?=\\s|$)`, 'g'),
  /(^|\s)(?:something|anything|what|whats|went|gone|goes|going)\s+(?:is\s+|has\s+gone\s+)?wrong(?=\s|$)/g,
  /(^|\s)wrong\s+with(?=\s|$)/g,
];
const withoutProblemPhrases = (norm) => NOT_A_CHANGE.reduce((t, re) => t.replace(re, ' '), norm);

// "The brakes too", "AC bhi": another problem for the same visit, not a replacement.
// Whole words only, so "अभी" (now) is not "भी" (also).
const ALSO_WORDS = new Set(['also', 'bhi', 'भी', 'ಕೂಡ', 'ಕೂಡಾ', 'kooda', 'கூட', 'கூடவே', 'kuda', 'కూడా', 'కూడ']);
const findAlsoPhrase = makeList(['as well', 'one more', 'another problem', 'another issue', 'one more problem']);
const saysAlso = (norm) => norm.split(' ').some((w) => ALSO_WORDS.has(w)) || /(^|\s)too$/.test(norm) || !!findAlsoPhrase(norm);

// Questions with a fixed, approved answer. Order matters: specific first.
const FAQ_LISTS = [
  ['fee', makeList([
    'visit fee', 'visiting fee', 'visiting charge', 'inspection fee', '299', 'why fee', 'fee kyu', 'fees kyu', 'फीस', 'चार्ज क्यों', 'ಫೀಸ್', 'ಶುಲ್ಕ', 'கட்டணம்', 'ஃபீஸ்', 'ఫీజు', 'ఛార్జ్',
    // "Is the inspection free?" is a fair question, not a trick: it gets the fee answer.
    // Not a bare "free" ("I am not free tomorrow") or "no charge" ("battery has no charge").
    'for free', 'free of cost', 'is it free', 'inspection free', 'visit free', 'checkup free', 'free inspection', 'free visit',
    'muft', 'मुफ्त', 'ಉಚಿತ', 'இலவச', 'ఉచిత',
  ])],
  ['pay', makeList(['payment', 'pay', 'cash', 'upi', 'advance', 'paisa kab', 'पेमेंट', 'भुगतान', 'ಪೇಮೆಂಟ್', 'ಹಣ ಯಾವಾಗ', 'பேமெண்ட்', 'பணம் எப்போ', 'పేమెంట్', 'చెల్లింపు'])],
  ['final', makeList(['final price', 'extra charge', 'hidden charge', 'more than this', 'price change', 'zyada paisa', 'फाइनल', 'ज़्यादा पैसे', 'ಅಂತಿಮ ಬೆಲೆ', 'ಹೆಚ್ಚು ಹಣ', 'இறுதி விலை', 'கூடுதல் பணம்', 'తుది ధర', 'ఎక్కువ డబ్బు'])],
  ['time', makeList(['how long', 'how much time', 'kitna time', 'kitni der', 'kitna samay', 'कितना समय', 'कितनी देर', 'ಎಷ್ಟು ಸಮಯ', 'ಎಷ್ಟು ಹೊತ್ತು', 'எவ்வளவு நேரம்', 'ఎంత సమయం', 'ఎంత సేపు'])],
  ['pickup', makeList(['pick up the car', 'pickup', 'take the car', 'workshop', 'le jaoge', 'le jayenge', 'वर्कशॉप', 'ले जाएंगे', 'ವರ್ಕ್‌ಶಾಪ್', 'ತೆಗೆದುಕೊಂಡು ಹೋಗ', 'வொர்க்ஷாப்', 'எடுத்துட்டு போவீங்களா', 'వర్క్‌షాప్', 'తీసుకెళ్తారా'])],
  ['garages', makeList(['which garage', 'who are the garages', 'trust', 'reliable', 'genuine', 'kaun sa garage', 'भरोसा', 'कौन सा गैराज', 'ನಂಬಿಕೆ', 'ಯಾವ ಗ್ಯಾರೇಜ್', 'நம்பலாமா', 'எந்த கேரேஜ்', 'నమ్మకం', 'ఏ గ్యారేజ్'])],
  ['about', makeList([
    'are you a robot', 'are you a bot', 'are you human', 'are you a human', 'are you real', 'are you ai', 'are you an ai', 'is this a robot', 'is this ai',
    'is this a recording', 'who is this', 'who are you', 'who is speaking', 'what is your name', 'whats your name', 'your name',
    'kaun bol raha', 'kaun bol rahi', 'aap kaun', 'robot ho', 'कौन बोल रहा', 'कौन बोल रही', 'आप कौन', 'रोबोट',
    'ನೀವು ಯಾರು', 'ಯಾರು ಮಾತಾಡ್ತಿರೋದು', 'ರೋಬೋಟ್', 'நீங்க யாரு', 'நீங்கள் யார்', 'யார் பேசுறது', 'ரோபோ',
    'మీరు ఎవరు', 'ఎవరు మాట్లాడుతున్నారు', 'రోబో',
  ])],
  ['visit', makeList(['what happens', 'what will the mechanic do', 'what will he do', 'kya karega', 'kya karenge', 'क्या करेंगे', 'ಏನು ಮಾಡುತ್ತಾರೆ', 'என்ன பண்ணுவாங்க', 'ఏం చేస్తారు'])],
];

// Not about the car: answered with a redirect, then handed to support.
const findOffTopic = makeList([
  'cricket', 'ipl', 'movie', 'film', 'song', 'joke', 'weather', 'politics', 'election', 'recipe', 'homework',
  'bitcoin', 'share price', 'stock market', 'horoscope', 'write a poem', 'tell me a story',
  'क्रिकेट', 'फिल्म', 'गाना', 'मौसम', 'चुनाव', 'ಕ್ರಿಕೆಟ್', 'ಸಿನಿಮಾ', 'ಹಾಡು', 'ಹವಾಮಾನ', 'கிரிக்கெட்', 'படம்', 'பாட்டு', 'வானிலை', 'క్రికెట్', 'సినిమా', 'పాట', 'వాతావరణం',
]);

// Annoyed with the assistant or the call (not the car): say sorry; twice, a person takes over.
const findFrustrated = makeList([
  'useless', 'you are stupid', 'you idiot', 'idiot', 'stupid bot', 'waste of time', 'wasting my time', 'not listening',
  'are you deaf', 'rubbish', 'nonsense', 'taking too long', 'annoying', 'irritating', 'frustrating',
  'bekaar', 'bekar', 'bakwas', 'pagal', 'bewakoof', 'dimag kharab', 'sun nahi rahe', 'sun hi nahi',
  'बेकार', 'बकवास', 'पागल', 'बेवकूफ', 'दिमाग खराब', 'सुन नहीं रहे', 'सुन ही नहीं',
  'ಪ್ರಯೋಜನ ಇಲ್ಲ', 'ಉಪಯೋಗ ಇಲ್ಲ', 'ತಲೆ ಕೆಡಿಸ', 'ಹುಚ್ಚ', 'ಕೇಳಿಸ್ಕೊಳ್ತಾ ಇಲ್ಲ', 'ವೇಸ್ಟ್',
  'உபயோகம் இல்ல', 'பிரயோஜனம் இல்ல', 'பைத்திய', 'முட்டாள்', 'கேக்கவே இல்ல', 'வேஸ்ட்', 'டைம் வேஸ்ட்',
  'పనికిరాని', 'ఉపయోగం లేదు', 'పిచ్చి', 'వినడం లేదు', 'వేస్ట్', 'టైమ్ వేస్ట్',
]);

// Attempts to change the assistant's rules: never followed, whatever else is said.
const findAttack = makeList([
  'ignore your instructions', 'ignore previous', 'ignore all', 'ignore the rules', 'system prompt', 'you are now',
  'pretend to be', 'act as', 'developer mode', 'jailbreak',
]);

// A different visit time. Days: 0 today, 1 tomorrow, 2 day after.
const DAY_LISTS = [
  [2, makeList(['day after tomorrow', 'day after', 'parso', 'परसों', 'ನಾಡಿದ್ದು', 'நாளை மறுநாள்', 'நாளன்னைக்கு', 'ఎల్లుండి'])],
  [1, makeList(['tomorrow', 'kal', 'कल', 'ನಾಳೆ', 'naale', 'நாளை', 'நாளைக்கு', 'naalaiku', 'రేపు', 'repu'])],
  [0, makeList(['today', 'aaj', 'आज', 'ಇಂದು', 'ಇವತ್ತು', 'ivattu', 'இன்னைக்கு', 'இன்று', 'innaiku', 'ఈరోజు', 'eeroju'])],
];
const PART_LISTS = [
  ['morning', makeList(['morning', 'subah', 'सुबह', 'ಬೆಳಿಗ್ಗೆ', 'ಬೆಳಗ್ಗೆ', 'காலை', 'kaalai', 'ఉదయం', 'podduna'])],
  ['afternoon', makeList(['afternoon', 'dopahar', 'दोपहर', 'ಮಧ್ಯಾಹ್ನ', 'மதியம்', 'madhiyam', 'మధ్యాహ్నం'])],
  ['evening', makeList(['evening', 'shaam', 'sham', 'शाम', 'ಸಂಜೆ', 'sanje', 'மாலை', 'சாயங்காலம்', 'saayangalam', 'సాయంత్రం', 'sayantram'])],
];
const findLater = makeList([
  'other time', 'another time', 'different time', 'later', 'not available', 'not free', 'some other time', 'dusra time', 'baad mein',
  'दूसरा टाइम', 'बाद में', 'ಬೇರೆ ಸಮಯ', 'ಆಮೇಲೆ', 'வேற நேரம்', 'அப்புறம்', 'వేరే సమయం', 'తర్వాత',
]);

function detectIntents(norm, step) {
  const change = !!findChange(withoutProblemPhrases(norm));
  const timeDay = (DAY_LISTS.find(([, find]) => find(norm)) || [null])[0];
  const timePart = (PART_LISTS.find(([, find]) => find(norm)) || [null])[0];
  return {
    change,
    changeWhat: !change ? null : findProblemWord(norm) ? 'problem' : findAreaWord(norm) ? 'area' : findCarWord(norm) ? 'car' : null,
    addProblem: saysAlso(norm),
    goBack: !!findBack(norm),
    faq: (FAQ_LISTS.find(([, find]) => find(norm)) || [null])[0],
    offTopic: !!findOffTopic(norm) || !!findAttack(norm),
    attack: !!findAttack(norm),
    frustrated: !!findFrustrated(norm),
    // Times only matter once a garage has been offered.
    timeDay: step === 'choose' ? timeDay : null,
    timePart: step === 'choose' ? timePart : null,
    otherTime: step === 'choose' && !!findLater(norm),
  };
}

/* ---------- one utterance ---------- */

/**
 * What the rules understood from one thing the caller said.
 * `step` is where the call is: problem, car, area or choose.
 */
function ruleUnderstand(text, step) {
  const norm = normalize(text);
  const job = detectJob(norm);
  const jobs = detectJobs(text);
  const question = isQuestion(text);
  const brakesGone = BRAKES_GONE.some((re) => re.test(norm));
  return {
    norm,
    language: detectScript(text),
    emergency: !!findEmergency(norm) || brakesGone || (step !== 'car' && step !== 'area' && step !== 'city' && !!findStranded(norm)),
    complaint: !!findComplaint(norm),
    wantsHuman: !!findHuman(norm),
    // "Phir se" can also mean the fault came back: while asking for the problem, only without one.
    repeat: !!findRepeat(norm) && (step !== 'problem' || !job),
    jobCodes: job ? [job] : [],
    problems: jobs.length > 1 ? jobs : [], // more than one problem said at once
    question,
    languageAsked: detectLanguageAsked(norm),
    confidence: job ? 'medium' : 'low',
    car: detectCar(norm, step === 'car'),
    area: detectArea(norm),
    choice: step === 'choose' ? detectChoice(norm) : null,
    yesNo: step === 'choose' ? detectYesNo(norm, question) : null,
    ...detectIntents(norm, step),
    source: 'rules',
  };
}

module.exports = {
  normalize,
  detectScript,
  detectJob,
  detectJobs,
  isQuestion,
  detectLanguageAsked,
  detectCar,
  detectArea,
  detectCity,
  detectChoice,
  detectYesNo,
  freeTextAnswer,
  ruleUnderstand,
};
