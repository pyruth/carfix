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

const { catalogue, CARS, latestModelYear } = require('./pricing');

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

/**
 * Every place a list's keywords are said, as [{ raw, at, end }] in the
 * normalized text, so the words around each one can be checked. Latin
 * keywords match whole words, as in makeList. Indic keywords match:
 *   'part'  anywhere, as makeList does ("ಬ್ರೇಕ್‌ನಲ್ಲಿ" = "in the brake");
 *   'start' only at the start of a word, so "ஃபயர்" (fire) is not found in "மிஸ்ஃபயர்" (misfire);
 *   'word'  only as a whole word, so "आग" (fire) is not found in "आगे" (ahead).
 */
function makeFinder(keywords, indic = 'part') {
  const items = keywords
    .map((raw) => {
      const k = normalize(raw);
      if (!k) return null;
      const e = escapeRe(k);
      let re;
      if (isAscii(k)) re = new RegExp(`(^|[^a-z0-9])(${e})(?=$|[^a-z0-9])`, 'g');
      else if (indic === 'start') re = new RegExp(`(^|\\s)(${e})`, 'g');
      else if (indic === 'word') re = new RegExp(`(^|\\s)(${e})(?=\\s|$)`, 'g');
      else re = new RegExp(`()(${e})`, 'g');
      return { raw, len: k.length, re };
    })
    .filter(Boolean);
  return (norm) => {
    const hits = [];
    for (const { raw, len, re } of items) {
      for (const m of String(norm || '').matchAll(re)) {
        const at = m.index + m[1].length;
        hits.push({ raw, at, end: at + len });
      }
    }
    return hits;
  };
}

/** The whole word a hit is in (Indic words carry endings: "தீப்பிடிக்கல"), and the next two words after it. */
function around(norm, hit) {
  const wordEnd = hit.end + norm.slice(hit.end).match(/^\S*/)[0].length;
  const wordStart = norm.lastIndexOf(' ', hit.at) + 1;
  const [next = '', then = ''] = norm.slice(wordEnd).trim().split(' ');
  return { word: norm.slice(wordStart, wordEnd), hasEnding: wordEnd > hit.end, next, then };
}

/* ---------- "not", attached to a word ---------- */

// English puts "not" before the word ("no fire", "it wasn't an accident");
// Hindi, Kannada, Tamil and Telugu put it after ("aag nahi hai", "benki illa",
// "accident aagala", "ప్రమాదం జరగలేదు"). Only the words right next to it count.
const NOT_BEFORE_WORD = /(^|\s)(no|not|never|nothing|nobody|t)\s+((a|an|any|the|on|of|is|was|got|one|been|like)\s+){0,2}$/;
const NOT_AFTER_WORDS = new Set([
  'illa', 'illai', 'ille', 'illae', 'ila', 'alla', 'kaadu', 'kadu', 'nahi', 'nahin', 'nai', 'nahee', 'ledu', 'ledhu', 'levu',
  // Tamil "did not ..." in English letters, listed one by one: an ending rule such
  // as "-gala" would also catch places ("Koramangala").
  'agala', 'agalla', 'aagala', 'aagale', 'aagalai', 'aagalla', 'pidikala', 'pidikkala', 'pudikala', 'pudikkala', 'nadakkala', 'nadakala',
  'eriyala', 'eriyale', 'pathala', 'pathikala', 'pathikkala', 'varala', 'varale',
  'नहीं', 'नही', 'ಇಲ್ಲ', 'ಇಲ್ಲಾ', 'ಅಲ್ಲ', 'இல்ல', 'இல்லை', 'இல்லே', 'அல்ல', 'లేదు', 'లేవు', 'కాదు',
]);
// A word that is itself "did not" / "is not": ஆகல, பிடிக்கல (Tamil), ಆಗಿಲ್ಲ, ಹತ್ತಿಲ್ಲ (Kannada),
// జరగలేదు (Telugu), aagala, aagilla, jaragaledu (in English letters).
const KANNADA_NOT_ENDING = /\u0CBF\u0CB2\u0CCD\u0CB2\u0CBE?$/; // "-ಿಲ್ಲ": ಆಗಿಲ್ಲ, ಹತ್ತಿಲ್ಲ, ಇರೋದಿಲ್ಲ
const TELUGU_NOT_ENDING = /(లేదు|లేవు|లేను|లేము|లేదండి)$/; // జరగలేదు, రాలేదు, ఉండలేను
const INDIC_NOT_ENDINGS = [
  /[\u0B95-\u0BB9]\u0BB2\u0BC8?$/, // a Tamil consonant (க to ஹ) then ல or லை: "ஆகல", "வரல"; not "கார்ல" (in the car)
  /வில்லை$/,
  KANNADA_NOT_ENDING,
  TELUGU_NOT_ENDING,
];
// In English letters only the Kannada "-illa" (aagilla, hattilla) and Telugu "-ledu"
// (jaragaledu, kaledu) endings, which no place name or ordinary word ends in.
const NOT_ENDINGS = [...INDIC_NOT_ENDINGS, /^[a-z]{2,}(illa|ilaa|ledu|ledhu)$/];
const NOT_FILLERS = new Set([
  'onnum', 'onnume', 'ethuvum', 'edhuvum', 'kuch', 'koi', 'bilkul', 'to', 'toh', 'hua', 'hui', 'hai', 'lagi', 'laga', 'enu', 'enoo', 'yenu', 'emi', 'em', 'emee',
  'कुछ', 'कोई', 'बिल्कुल', 'तो', 'हुआ', 'हुई', 'है', 'लगी', 'लगा', 'ஒண்ணும்', 'ஒன்னும்', 'எதுவும்', 'ಏನೂ', 'ಏನು', 'ఏమీ', 'ఏం', 'ఏమి',
]);
const isNotWord = (w) => !!w && (NOT_AFTER_WORDS.has(w) || NOT_ENDINGS.some((re) => re.test(w)));

/** True when a "not" is attached to this hit, before it or after it, in any of the five languages. */
function saidNot(norm, hit) {
  if (NOT_BEFORE_WORD.test(norm.slice(0, hit.at))) return true;
  const { word, hasEnding, next, then } = around(norm, hit);
  if (hasEnding && INDIC_NOT_ENDINGS.some((re) => re.test(word))) return true; // "தீப்பிடிக்கல"
  return isNotWord(next) || (NOT_FILLERS.has(next) && isNotWord(then));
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
const jobFinders = catalogue.jobs
  .filter((j) => j.keywords.length)
  .map((j) => ({ code: j.code, hits: makeFinder(j.keywords) }));

// "Water wash vendaam", "no need for AC service": a job the caller turns down.
// Only "don't want" words count, never a plain "not": "AC not cooling" is the AC job.
const NO_WANT_BEFORE = /(^|\s)(don t want|dont want|do not want|don t need|dont need|do not need|no need of|no need for|no need to|no need|not interested in)\s+((a|an|the|any|my|car|to|get|do|this|that)\s+){0,3}$/;
const findNoWant = makeFinder([
  'vendaam', 'vendam', 'venaam', 'venda', 'vendaa', 'vena', 'venaa', 'thevai illa', 'thevai illai', 'thevaiyilla', 'thevayilla',
  'nahi chahiye', 'nahin chahiye', 'nai chahiye', 'nahi chaiye', 'mat karo', 'mat karna', 'mat kijiye', 'mat karwao', 'rehne do', 'rehne dijiye',
  'beda', 'bedaa', 'bekilla', 'bekagilla', 'vaddu', 'vaddhu', 'voddu', 'avasaram ledu', 'akkarledu', 'akkaraledu',
  'not needed', 'not required', 'not necessary', 'not wanted', 'no need',
  'வேண்டாம்', 'வேணாம்', 'வேணா', 'தேவையில்லை', 'தேவை இல்லை', 'தேவையில்ல',
  'नहीं चाहिए', 'नही चाहिए', 'मत करो', 'मत करना', 'मत कीजिए', 'मत करवाओ', 'रहने दो', 'रहने दीजिए', 'जरूरत नहीं',
  'ಬೇಡ', 'ಬೇಕಿಲ್ಲ', 'ಬೇಕಾಗಿಲ್ಲ', 'ಅಗತ್ಯ ಇಲ್ಲ', 'వద్దు', 'అవసరం లేదు', 'అక్కర్లేదు',
], 'start');
// Words that may sit between the job and the "don't want": "AC service vendaam", "wash is not needed".
const NO_WANT_FILLERS = new Set([
  'service', 'servicing', 'repair', 'check', 'checkup', 'work', 'job', 'is', 'are', 'also', 'too', 'bhi', 'kooda', 'kuda', 'ka', 'ki', 'ke',
  'panna', 'pannanum', 'pannunga', 'karna', 'karana', 'karwana', 'karwani', 'karni', 'maadi', 'maadodu', 'maadsodu', 'cheyyali', 'cheyyadam', 'cheyyandi',
  'सर्विस', 'रिपेयर', 'चेक', 'करना', 'करवाना', 'करवानी', 'करनी', 'भी', 'का', 'की', 'के', 'சர்வீஸ்', 'ரிப்பேர்', 'செக்', 'பண்ண', 'பண்ணனும்', 'கூட',
  'ಸರ್ವಿಸ್', 'ರಿಪೇರಿ', 'ಚೆಕ್', 'ಮಾಡೋದು', 'ಮಾಡಿಸೋದು', 'ಕೂಡ', 'సర్వీస్', 'రిపేర్', 'చెక్', 'చేయడం', 'చేయించడం', 'కూడా',
]);

function turnedDown(norm, hit) {
  if (NO_WANT_BEFORE.test(norm.slice(0, hit.at))) return true;
  let rest = norm.slice(hit.end).replace(/^\S*/, '').trim();
  for (let skipped = 0; ; skipped++) {
    if (findNoWant(rest).some((h) => h.at === 0)) return true;
    const first = rest.split(' ')[0];
    if (skipped === 2 || !NO_WANT_FILLERS.has(first)) return false;
    rest = rest.slice(first.length).trim();
  }
}

/** The jobs said and not turned down, in catalogue order. */
function wantedJobs(norm) {
  const said = jobFinders.map(({ code, hits }) => ({ code, hits: hits(norm) }));
  // "AC service", "brake check": the general-service word right after another
  // job's word belongs to that job, so "no need for AC service" leaves no job.
  const others = said.filter((s) => s.code !== 'GEN-SVC').flatMap((s) => s.hits);
  const partOfAnother = (h) => others.some((o) => o.end <= h.at && /^\s+$/.test(norm.slice(o.end, h.at)));
  return said
    .filter(({ code, hits }) => hits.some((h) => !(code === 'GEN-SVC' && partOfAnother(h)) && !turnedDown(norm, h)))
    .map((s) => s.code);
}

function detectJob(norm) {
  return wantedJobs(norm)[0] || null;
}

/**
 * detectJob for a whole utterance, where a "don't want" reaches only as far
 * as the next comma: "No need for AC, brake check" is the brake job.
 */
function detectJobInText(text) {
  const norm = normalize(text);
  const clauses = String(text || '').split(/[,;!?।]/).map(normalize).filter(Boolean);
  const wanted = new Set(clauses.flatMap(wantedJobs));
  for (const { code, hits } of jobFinders) {
    if (!hits(norm).length) continue;
    // Words said across a comma still count, as they always did.
    if (wanted.has(code) || !clauses.some((c) => hits(c).length)) return code;
  }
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

const carMatchers = CARS.map((c) => ({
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

const compact = (t) => normalize(t).replace(/\s+/g, '');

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
  const own = ownMentions(norm, cands, allowWeak);
  const real = cands.filter((x) => own.get(x).length);
  if (real.length < 2) return { m: real[0] || cands[0], unsure: false };
  const lastAt = (x) => Math.max(...own.get(x).map((s) => s.at));
  return { m: real.reduce((a, b) => (lastAt(b) > lastAt(a) ? b : a)), unsure: true };
}

/** Each candidate car's own mentions: not inside a longer name, not another car's own name. */
function ownMentions(norm, cands, allowWeak) {
  const spans = new Map(cands.map((x) => [x, mentions(norm, x.car, allowWeak)]));
  const all = [...spans.values()].flat();
  const inside = (s) => all.some((o) => o.at <= s.at && o.end >= s.end && o.end - o.at > s.end - s.at);
  // "XUV700" is both the XUV700's own name and one of the "Mahindra XUV" entry's
  // spellings: the same words count only for the car whose own name they are.
  const ownName = (x, s) => compact(x.car.name).includes(compact(norm.slice(s.at, s.end)));
  const sameSpan = (x, s) => spans.get(x).some((o) => o.at === s.at && o.end === s.end);
  const someoneElses = (x, s) => !ownName(x, s) && cands.some((y) => y !== x && ownName(y, s) && sameSpan(y, s));
  return new Map(cands.map((x) => [x, spans.get(x).filter((s) => !inside(s) && !someoneElses(x, s))]));
}

// "..., it is the Creta", "Swift, sorry, Creta", "booking is for the Creta": the
// words that pick one car out of two named. Only the cars named after the last one count.
const CAR_PICK_CUE = /(^|\s)(it is|it s|its|this is|i mean|sorry|actually|booking is for|booking for|book for|the one is|for now|first the|mainly|only|just|sirf|bas)(?=\s|$)/g;

/**
 * Every different car we know named in a sentence, in the order first said,
 * leaving out cars said with "not" ("not the Creta") and names inside longer
 * ones ("Swift" in "Swift Dzire"). `chosen` is the one picked out with a cue
 * word ("I have a Swift and a Creta, it is the Creta"), else null.
 *   -> { cars: [{ name, segment, known }], chosen }
 */
function namedCars(norm, allowWeak = false) {
  const text = String(norm || '');
  const live = carMatchers.filter((m) => (m.strong(text) || (allowWeak && m.weak(text))) && !negated(text, m.car));
  if (live.length < 2) return { cars: live.map((m) => ({ name: m.car.name, segment: m.car.segment, known: true })), chosen: null };
  const own = ownMentions(text, live, allowWeak);
  const real = live.filter((x) => own.get(x).length);
  const firstAt = (x) => Math.min(...own.get(x).map((s) => s.at));
  const cars = real.sort((a, b) => firstAt(a) - firstAt(b)).map((m) => ({ name: m.car.name, segment: m.car.segment, known: true }));
  let chosen = null;
  const cues = [...text.matchAll(CAR_PICK_CUE)];
  if (cars.length > 1 && cues.length) {
    const cueEnd = cues[cues.length - 1].index + cues[cues.length - 1][0].length;
    const after = real.filter((x) => own.get(x).some((s) => s.at >= cueEnd));
    const before = real.filter((x) => own.get(x).some((s) => s.at < cueEnd));
    if (after.length === 1 && before.length) chosen = cars.find((c) => c.name === after[0].car.name);
  }
  return { cars, chosen };
}

/* ---------- "I don't know", "small car", "only the AC" ---------- */

// Not knowing the answer (the car's model, the area), in the five languages and in English letters.
const findDontKnow = makeList([
  "don't know", 'dont know', 'do not know', 'no idea', 'not sure', 'no clue', "can't remember", 'cant remember', "don't remember", 'dont remember',
  'do not remember', 'forgot', 'forget the name', 'not known',
  'pata nahi', 'pata nahin', 'pata nai', 'nahi pata', 'nahin pata', 'maloom nahi', 'malum nahi', 'nahi maloom', 'yaad nahi', 'yad nahi',
  'पता नहीं', 'पता नही', 'मालूम नहीं', 'याद नहीं', 'नहीं पता',
  'gottilla', 'gotilla', 'gothilla', 'gottila', 'goth illa', 'gotti illa', 'nenapilla', 'nenapu illa', 'ಗೊತ್ತಿಲ್ಲ', 'ಗೊತ್ತಿಲ', 'ಗೊತ್ತಾಗ್ತಿಲ್ಲ', 'ನೆನಪಿಲ್ಲ',
  'theriyadhu', 'theriyathu', 'theriyadu', 'teriyadhu', 'teriyathu', 'theriyala', 'theriyale', 'teriyala', 'therila', 'theriyalai', 'gnabagam illa', 'nyabagam illa',
  'தெரியாது', 'தெரியல', 'தெரியலை', 'தெரியவில்லை', 'ஞாபகம் இல்ல', 'ஞாபகம் இல்லை',
  'teliyadu', 'teliyadhu', 'theliyadu', 'teliyatledu', 'teliyaledu', 'telidu', 'teledu', 'gurtu ledu', 'gurthu ledu',
  'తెలియదు', 'తెలీదు', 'తెలియట్లేదు', 'తెలియలేదు', 'గుర్తు లేదు',
]);

// The size of a car, for a caller who does not know the model.
const SIZE_LISTS = [
  ['suv', makeList([
    'suv', 's u v', 'big', 'big car', 'large', 'jeep', 'seven seater', '7 seater', 'muv', 'badi', 'bada', 'badi gaadi', 'dodda', 'periya', 'periyadhu', 'pedda',
    'एसयूवी', 'बडी', 'बडा', 'ಎಸ್‌ಯುವಿ', 'ಎಸ್ಯುವಿ', 'ದೊಡ್ಡ', 'எஸ்யூவி', 'எஸ்யுவி', 'பெரிய', 'பெருசு', 'ఎస్‌యూవీ', 'ఎస్యూవీ', 'పెద్ద',
  ])],
  ['sedan', makeList([
    'sedan', 'saloon', 'medium', 'medium car', 'dicky wali', 'boot wali', 'सेडान', 'मीडियम', 'ಸೆಡಾನ್', 'ಮೀಡಿಯಂ', 'செடான்', 'மீடியம்', 'సెడాన్', 'మీడియం',
  ])],
  ['hatchback', makeList([
    'small', 'small car', 'hatchback', 'hatch back', 'hatch', 'mini', 'chhoti', 'choti', 'chota', 'chhota', 'chikka', 'chikkadu', 'sanna', 'chinna', 'sinna', 'chinnadhi', 'chinnadi', 'chinna car',
    'छोटी', 'छोटा', 'हैचबैक', 'ಸಣ್ಣ', 'ಚಿಕ್ಕ', 'ಹ್ಯಾಚ್‌ಬ್ಯಾಕ್', 'சின்ன', 'சின்னது', 'ஹேட்ச்பேக்', 'చిన్న', 'హ్యాచ్‌బ్యాక్',
  ])],
];

/** 'hatchback', 'sedan' or 'suv' when exactly one size is said, else null. */
function detectCarSize(norm) {
  const said = SIZE_LISTS.filter(([, find]) => find(norm)).map(([size]) => size);
  return said.length === 1 ? said[0] : null;
}

// "The same problem", "wahi", "அதே": the problem said for the last booking.
const findSame = makeList(['same', 'same problem', 'same thing', 'same issue', 'wahi', 'vahi', 'wohi', 'वही', 'adhe', 'ade', 'ಅದೇ', 'அதே', 'அதே பிரச்சனை', 'అదే']);

// "No, that's all", "thanks", "bas": nothing more for us on this call.
const findDone = makeList([
  "that's all", 'thats all', 'that is all', 'nothing else', 'nothing more', 'nothing', 'no thanks', 'thank you', 'thanks', 'thank u', 'bye', 'goodbye', 'good bye', 'all good', "that's it", 'thats it',
  'bas', 'bas itna', 'itna hi', 'kuch nahi', 'kuch nahin', 'dhanyavad', 'dhanyawad', 'shukriya', 'aur kuch nahi', 'enu illa', 'yenu illa', 'ashte', 'dhanyavadagalu', 'onnum illa', 'onnum venda', 'nandri', 'nanri', 'avlo dhan', 'avlothaan', 'emi ledu', 'emi vaddu', 'antha', 'dhanyavaadalu',
  'बस', 'कुछ नहीं', 'धन्यवाद', 'शुक्रिया', 'और कुछ नहीं', 'ಏನೂ ಇಲ್ಲ', 'ಅಷ್ಟೇ', 'ಧನ್ಯವಾದ', 'ஒண்ணும் இல்ல', 'ஒன்றும் இல்லை', 'அவ்வளவுதான்', 'நன்றி', 'ఏమీ లేదు', 'అంతే', 'ధన్యవాదాలు',
]);

// Taking one problem out of the visit: "remove the brakes", "only AC", "no AC, just brakes",
// "brake hata do", "ಬ್ರೇಕ್ ಬೇಡ", "பிரேக் வேண்டாம்", "బ్రేక్ వద్దు" (those last ones are turnedDown).
const REMOVE_BEFORE = /(^|\s)(remove|delete|drop|cancel|skip|forget|forget about|leave out|take out|take off|without|no more|minus)\s+((the|my|that|this|a|an)\s+)?$/;
const NO_BEFORE = /(^|\s)(no)\s+((the|my)\s+)?$/; // "no AC, just brakes": a removal only next to an "only"
const NOT_THE_BEFORE = /(^|\s)(not|its not|it s not|it is not)\s+(the|my)\s+$/; // "not the brakes, it is the clutch"
const findRemoveAfter = makeFinder([
  'remove', 'removed', 'cancel', 'hata', 'hatao', 'hata do', 'hatado', 'hata dijiye', 'nikal do', 'nikalo', 'nikaal do', 'chhodo', 'chhod do', 'rehne do',
  'tegedu', 'tegedubidi', 'tegi', 'tegeyiri', 'thegedu', 'tegdbidi', 'bidi', 'eduthudu', 'eduthudunga', 'eduthu vidunga', 'eduthuru', 'vittudu', 'vittudunga',
  'teeseyi', 'teeseyandi', 'teesey', 'teesesey', 'teesestha', 'vadileyandi', 'vadileyi',
  'हटा', 'हटाओ', 'हटा दो', 'निकाल', 'छोड़ दो', 'छोड दो', 'ತೆಗೆ', 'ತೆಗೆದು', 'ಬಿಡಿ', 'எடுத்துடு', 'எடுத்துவிடு', 'எடுத்துடுங்க', 'விட்டுடு', 'விட்டுடுங்க', 'తీసే', 'తీసివే', 'వదిలే',
], 'start');
const ONLY_BEFORE = /(^|\s)(only|just|sirf|bas|keval|kewal|सिर्फ|बस|केवल)\s+((the|my|a|an)\s+)?$/;
const ONLY_AFTER = new Set(['only', 'mattum', 'mattumthan', 'mattum thaan', 'maatra', 'matra', 'maathra', 'matrame', 'maatrame', 'hi', 'ही', 'ಮಾತ್ರ', 'ಮಾತ್ರಾ', 'மட்டும்', 'மட்டும்தான்', 'మాత్రమే', 'మాత్రం']);
const ONLY_SKIP = new Set(['service', 'servicing', 'repair', 'check', 'problem', 'issue', 'ka', 'ki', 'ke', 'ko', 'सर्विस', 'रिपेयर', 'ಸರ್ವಿಸ್', 'ರಿಪೇರಿ', 'சர்வீஸ்', 'ரிப்பேர்', 'సర్వీస్', 'రిపేర్']);

/** The word after a hit and up to one filler ("AC service only", "brake ko hata do"). */
function wordsAfter(norm, hit) {
  const rest = norm.slice(hit.end).replace(/^\S*/, '').trim().split(' ').filter(Boolean);
  return ONLY_SKIP.has(rest[0]) || NO_WANT_FILLERS.has(rest[0]) ? rest.slice(1) : rest;
}

/**
 * Taking a problem out, or keeping only one: { removed: [codes], only: [codes],
 * others: [codes] } (others: jobs said with neither, such as the clutch in "not
 * the brakes, it is the clutch"). A job counts as removed only when every
 * mention of it is. Null when nothing is removed and nothing is "only".
 */
function detectRemoval(norm) {
  const text = String(norm || '');
  const said = jobFinders.map(({ code, hits }) => ({ code, hits: hits(text) })).filter((s) => s.hits.length);
  if (!said.length) return null;
  const others = said.filter((s) => s.code !== 'GEN-SVC').flatMap((s) => s.hits);
  const partOfAnother = (h) => others.some((o) => o.end <= h.at && /^\s+$/.test(text.slice(o.end, h.at)));
  const marks = said.map(({ code, hits }) => {
    const kinds = hits
      .filter((h) => !(code === 'GEN-SVC' && partOfAnother(h)))
      .map((h) => {
        const before = text.slice(0, h.at);
        const next = wordsAfter(text, h);
        const rest = next.join(' ');
        if (REMOVE_BEFORE.test(before) || turnedDown(text, h) || findRemoveAfter(rest).some((x) => x.at === 0)) return 'removed';
        if (ONLY_BEFORE.test(before) || ONLY_AFTER.has(next[0])) return 'only';
        if (NO_BEFORE.test(before)) return 'no';
        if (NOT_THE_BEFORE.test(before)) return 'not';
        return 'other';
      });
    return { code, kinds };
  }).filter((m) => m.kinds.length);
  const has = (m, k) => m.kinds.includes(k);
  const only = marks.filter((m) => has(m, 'only')).map((m) => m.code);
  const plain = marks.filter((m) => has(m, 'other')).map((m) => m.code);
  // "no AC" only beside an "only"; "not the brakes" only beside another job.
  const removed = marks
    .filter((m) => !has(m, 'other') && !has(m, 'only'))
    .filter((m) => m.kinds.every((k) => k === 'removed' || (k === 'no' && only.length) || (k === 'not' && (only.length || plain.length))))
    .map((m) => m.code);
  if (!removed.length && !only.length) return null;
  return { removed, only, others: plain.filter((c) => !removed.includes(c) && !only.includes(c)) };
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
const findEmergency = makeFinder([
  'accident', 'crash', 'crashed', 'collision', 'fire', 'on fire', 'burning', 'fuel leak', 'petrol leak',
  'diesel leak', 'petrol smell', 'fuel smell', 'gas smell', 'brake fail', 'brakes fail', 'brake failed',
  'brakes failed', 'brake failure', 'injured', 'hurt',
  // Smells and heat (December 2026): a danger even inside an ordinary sentence.
  'burning smell', 'burnt smell', 'smell of burning', 'something burning', 'burning plastic', 'plastic burning', 'plastic smell', 'smell of plastic',
  'melting', 'melted', 'smell of petrol', 'smell of fuel', 'diesel smell', 'smell of diesel', 'cng smell', 'lpg smell', 'gas leak', 'too hot to touch',
  'very hot to touch', 'cannot touch', "can't touch", 'cant touch', 'sparks', 'sparking', 'trapped',
  'जलने की बदबू', 'जलने की गंध', 'जलने की स्मेल', 'जलने की बू', 'प्लास्टिक जल', 'प्लास्टिक की बदबू', 'पेट्रोल की बदबू', 'पेट्रोल की गंध', 'पेट्रोल की स्मेल', 'गैस की बदबू', 'छू नहीं सकते', 'छूने लायक नहीं', 'चिंगारी',
  'ಸುಟ್ಟ ವಾಸನೆ', 'ಸುಡುವ ವಾಸನೆ', 'ಸುಟ್ಟ ಸ್ಮೆಲ್', 'ಪ್ಲಾಸ್ಟಿಕ್ ವಾಸನೆ', 'ಪ್ಲಾಸ್ಟಿಕ್ ಸುಟ್ಟ', 'ಪೆಟ್ರೋಲ್ ವಾಸನೆ', 'ಗ್ಯಾಸ್ ವಾಸನೆ', 'ಮುಟ್ಟೋಕೆ ಆಗಲ್ಲ', 'ಮುಟ್ಟಲು ಆಗದಷ್ಟು', 'ಕಿಡಿ',
  'கருகின வாசனை', 'கருகுன வாசனை', 'எரியுற வாசனை', 'எரிஞ்ச வாசனை', 'தீஞ்ச வாசனை', 'கருகல் வாசனை', 'பிளாஸ்டிக் வாசனை', 'பிளாஸ்டிக் எரி', 'பெட்ரோல் வாசனை', 'பெட்ரோல் ஸ்மெல்', 'கேஸ் வாசனை', 'தொட முடியல', 'தொட முடியாத', 'தீப்பொறி',
  'కాలిన వాసన', 'కాలుతున్న వాసన', 'ప్లాస్టిక్ వాసన', 'ప్లాస్టిక్ కాలు', 'పెట్రోల్ వాసన', 'గ్యాస్ వాసన', 'ముట్టుకోలేనంత', 'తాకలేనంత', 'నిప్పురవ్వ',
  'एक्सीडेंट', 'दुर्घटना', 'आग लग', 'ब्रेक फेल', 'पेट्रोल लीक',
  'ಅಪಘಾತ', 'ಆಕ್ಸಿಡೆಂಟ್', 'ಬೆಂಕಿ', 'ಬ್ರೇಕ್ ಫೇಲ್',
  'விபத்து', 'ஆக்சிடென்ட்', 'ஆக்ஸிடென்ட்', 'தீ பிடி', 'தீப்பிடி', 'தீ பற்றி', 'நெருப்பு', 'பிரேக் ஃபெயில்',
  'ప్రమాదం', 'యాక్సిడెంట్', 'మంటలు', 'నిప్పు', 'బ్రేక్ ఫెయిల్',
]);

// The same dangers as people also say them: English words written in Indian
// scripts ("ஃபயர்", "एक्सिडेंट") and Indian words in English letters ("aag",
// "benki", "nippu"). Indic words only at the start of a word, so the "ஃபயர்"
// in "மிஸ்ஃபயர்" (misfire) is not a fire.
const findDanger = makeFinder([
  'flames', 'flame', 'caught fire', 'catch fire', 'catching fire', 'benki', 'neruppu', 'nerupu', 'nippu', 'mantalu',
  'thee pidichiruchu', 'thee pidichu', 'thee pudichu', 'thee pudichiruchu', 'thee pidichidichu', 'thee pathikichu', 'thee patthikichu', 'thee pidikkudhu', 'thee pidikuthu',
  'axident', 'aksident', 'accidant', 'eksident', 'durghatna', 'apaghata', 'vibathu', 'vibaththu', 'dhee kottindi', 'dhee kottesindi',
  'jalne ki smell', 'jalne ki badbu', 'jalne ki boo', 'jalne ki bu', 'plastic jal', 'petrol ki smell', 'petrol ki badbu', 'petrol ki boo', 'chhu nahi sakte', 'chu nahi sakte',
  'sutta vasane', 'suduva vasane', 'sutta smell', 'plastic vasane', 'petrol vasane', 'muttoke aagalla', 'muttak agalla',
  'karugina vasanai', 'karugura vasanai', 'kariyura smell', 'eriyura smell', 'eriyura vasanai', 'erinja vasanai', 'theenja vasanai', 'theeyura smell', 'karugal vasanai',
  'plastic vasanai', 'petrol vasanai', 'thoda mudiyala', 'thoda mudiyadha', 'thoda mudiyathu',
  'kalina vasana', 'kalutunna vasana', 'kaalina vasana', 'plastic vasana', 'petrol vasana', 'muttukolenantha', 'muttukolem',
  'break fail', 'breaks fail', 'break failed', 'break failure', 'brake fel', 'brake pidikala', 'brake pidikkala', 'brake pudikala', 'brake pudikkala',
  'brake hidithilla', 'brake hidiyuttilla', 'brake biltilla', 'brake bilthilla', 'brake padatledu', 'brake padatam ledu', 'brake padadam ledu',
  'फायर', 'एक्सिडेंट', 'ऐक्सिडेंट', 'टक्कर', 'ब्रेक फैल', 'ब्रेक्स फेल',
  'ಫೈರ್', 'ಎಕ್ಸಿಡೆಂಟ್', 'ಆ್ಯಕ್ಸಿಡೆಂಟ್', 'ಡಿಕ್ಕಿ ಹೊಡೆ', 'ಬ್ರೇಕ್ ಫೈಲ್', 'ಬ್ರೇಕ್ಸ್ ಫೇಲ್',
  'ஃபயர்', 'பயர்', 'ஆக்சிடெண்ட்', 'ஆக்ஸிடெண்ட்', 'ஆக்சிடன்ட்', 'ஆக்ஸிடன்ட்', 'ஆக்சிடண்ட்', 'ஆக்ஸிடண்ட்', 'ப்ரேக் ஃபெயில்', 'பிரேக் பெயில்', 'பிரேக்ஸ் ஃபெயில்',
  'ఫైర్', 'మంట', 'ఆక్సిడెంట్', 'ఏక్సిడెంట్', 'ఎక్సిడెంట్', 'ఢీ కొట్ట', 'బ్రేక్ ఫైల్', 'బ్రేకులు ఫెయిల్', 'బ్రేక్స్ ఫెయిల్',
], 'start');
// Fire as a word on its own: "आग" but not "आगे" (ahead).
const findDangerWord = makeFinder(['आग', 'தீ'], 'word');

/**
 * Short words in English letters that mean danger in one language and
 * something else in another. Each counts only with a word of its own
 * language right before or after it:
 *   aag      Hindi "fire"        but Kannada "start aag tilla" = "won't start"
 *   takkar   Hindi "collision"   but Tamil slang "takkar" = "superb"
 *   pramadam Telugu "accident"   but Tamil "pramadam" = "excellent"
 *   manta    Telugu "flame"      but Hindi "nahi manta" = "does not agree"
 *   hoge     Kannada "smoke"     but Hindi "kitne paise hoge?" = "how much will it be?"
 */
function makeContextFinder(entries) {
  const items = entries.map((e) => ({ ...e, find: makeFinder([e.word]) }));
  return (norm) =>
    items.flatMap(({ find, before, after }) =>
      find(norm).filter((h) => {
        const prev = norm.slice(0, h.at).trim().split(' ').pop();
        return before.has(prev) || after.test(around(norm, h).next);
      }),
    );
}
const findDangerInContext = makeContextFinder([
  {
    word: 'aag', // "gaadi mein aag lag gayi", "aag pakad li", "aag nahi hai"
    before: new Set(['mein', 'me', 'mai', 'main', 'koi', 'ki', 'ka', 'se', 'bahut', 'badi']),
    after: /^(lag\w*|pakad\w*|pakd\w*|hai|ho|hui|huyi|nikal\w*|nikl\w*|aa|aayi|aai|dikh\w*|jal\w*|nahi|nahin|nai|bhi)$/,
  },
  {
    word: 'takkar', // "takkar ho gayi", "truck se takkar"
    before: new Set(['se', 'ki', 'ka', 'mein', 'me', 'badi', 'zor', 'jor', 'zordar', 'jordar']),
    after: /^(ho|hui|huyi|lag\w*|maar\w*|mar|mari|mara|nahi|nahin)$/,
  },
  {
    word: 'pramadam', // "pramadam jarigindi", "pramadam ayyindi", "pramadam emi ledu"
    before: new Set(['pedda', 'chinna', 'road', 'roddu']),
    after: /^(jarig\w*|jarag\w*|ayy\w*|ayin\w*|aind\w*|ledu|ledhu|emi|em|kaledu)$/,
  },
  {
    word: 'manta', // "manta vastondi", "manta pettindi", "manta antukundi"
    before: new Set(['pedda', 'chinna']),
    after: /^(vast\w*|vach\w*|pett\w*|ant\w*|undi|ledu|ledhu|lu)$/,
  },
]);
const findSmokeInContext = makeContextFinder([
  {
    word: 'hoge', // Kannada: "hoge bartide", "tumba hoge", "bonnet inda hoge"
    before: new Set(['tumba', 'bili', 'kappu', 'alli', 'inda', 'ninda', 'ella']),
    after: /^(bart\w*|barth\w*|banth\w*|band\w*|baruth\w*|barutt\w*|ide|idhe|aagt\w*|kaanis\w*|illa)$/,
  },
]);

// Smoke from the bonnet or inside the car is a danger; smoke from the exhaust
// ("black smoke from the silencer") is an engine fault, the ENG-DIAG job.
const findSmoke = makeFinder([
  'smoke', 'smoking', 'smoky', 'fumes', 'dhuan', 'dhuaan', 'dhua', 'dhuaa', 'dhuva', 'dhuwan', 'pugai', 'pogai', 'puhai',
  // Not a bare "poga": in Tamil it means "to go".
  'pogalu', 'poga vastundi', 'poga vastondi', 'poga vachindi', 'poga vastunnadi', 'poga osthundi', 'poga ostundi',
  'धुआं', 'धुआ', 'धुंआ', 'धूआं', 'धुएं', 'धुंए', 'स्मोक', 'ಹೊಗೆ', 'ಸ್ಮೋಕ್', 'புகை', 'ஸ்மோக்', 'పొగ', 'స్మోక్',
], 'start');
const findExhaust = makeList([
  'exhaust', 'silencer', 'silenser', 'silencor', 'muffler', 'tail pipe', 'tailpipe',
  'साइलेंसर', 'साइलेन्सर', 'सायलेंसर', 'एग्जॉस्ट', 'एग्जास्ट', 'ಸೈಲೆನ್ಸರ್', 'ಸೈಲನ್ಸರ್', 'ಎಕ್ಸಾಸ್ಟ್',
  'சைலன்சர்', 'சைலென்சர்', 'சைலன்ஸர்', 'எக்சாஸ்ட்', 'எக்ஸாஸ்ட்', 'సైలెన్సర్', 'ఎగ్జాస్ట్', 'ఎక్సాస్ట్',
]);
const findDangerPlace = makeList([
  'bonnet', 'bonet', 'hood', 'dashboard', 'dash board', 'cabin', 'inside the car', 'inside car', 'from inside', 'ac vent', 'vents', 'under the car', 'wiring', 'wires',
  'बोनट', 'बोनेट', 'डैशबोर्ड', 'अंदर से', 'ಬಾನೆಟ್', 'ಬೋನೆಟ್', 'ಡ್ಯಾಶ್‌ಬೋರ್ಡ್', 'ಒಳಗಿಂದ', 'ಒಳಗೆ',
  'போனட்', 'பானட்', 'பானெட்', 'டேஷ்போர்டு', 'உள்ளே', 'బానెట్', 'బోనెట్', 'డ్యాష్‌బోర్డ్', 'లోపల',
]);

/** Smoke said, not turned down ("no smoke"), and not only from the exhaust. */
function detectSmokeDanger(norm) {
  const said = [...findSmoke(norm), ...findSmokeInContext(norm)].some((h) => !saidNot(norm, h));
  return said && (!findExhaust(norm) || !!findDangerPlace(norm));
}

// Stranded on the road. Not checked while asking for the area, where
// "near the highway" is an address, not an emergency.
const findStranded = makeFinder([
  'breakdown', 'break down', 'broke down', 'broken down', 'towing', 'tow', 'stranded',
  // On the highway and stopped: stranded. "On the highway" alone is driving (detectDriving).
  'stuck on the highway', 'stopped on the highway', 'stuck on highway', 'stopped on highway', 'died on the highway', 'stalled on the highway',
  'middle of the road', 'emergency', 'beech raste', 'band pad',
  'ब्रेकडाउन', 'ब्रेक डाउन', 'बंद पड', 'बीच रास्ते', 'टोइंग', 'इमरजेंसी',
  'ಬ್ರೇಕ್ಡೌನ್', 'ಬ್ರೇಕ್ ಡೌನ್', 'ತುರ್ತು', 'ಟೋಯಿಂಗ್', 'ರಸ್ತೆ ಮಧ್ಯ',
  'பிரேக்டவுன்', 'பிரேக் டவுன்', 'நடுரோட்டில்', 'நடு ரோட்டில்', 'அவசரம்', 'டோயிங்',
  'బ్రేక్‌డౌన్', 'బ్రేక్ డౌన్', 'అత్యవసరం', 'టోయింగ్', 'రోడ్డు మధ్యలో',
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
  // "I want to talk to a person": the plain way most callers ask. Never a bare
  // "person" or "someone" ("someone hit my car" is a problem, not a request).
  'talk to a person', 'speak to a person', 'talk to someone', 'speak to someone', 'talk to somebody', 'speak to somebody',
  'talk with someone', 'speak with someone', 'talk with a person', 'speak with a person', 'live person', 'a person please',
  'someone from your team', 'manager', 'supervisor',
  'transfer me', 'transfer the call', 'transfer my call', 'connect me to a person', 'connect me to someone', 'connect me to somebody',
  'person please', 'call centre', 'call center', 'किसी व्यक्ति से', 'மனிதரிடம்', 'evaraina manishi',
  'kisi se baat', 'insaan', 'aadmi se', 'kisi aadmi', 'staff se',
  'aal kitta', 'aalu kitta', 'yaaravadhu kitta', 'yaaravathu kitta', 'manushan kitta', 'person kitta', // Tamil, romanised
  'manushya jote', 'manushyara jote', 'yaaradru jote', 'yaradru jote', 'obbaru jote', 'person jote', // Kannada, romanised
  'manishi tho', 'manishitho', 'evaraina tho', 'evarainatho', 'person tho', // Telugu, romanised
  'एजेंट', 'इंसान', 'आदमी से', 'किसी से बात', 'कस्टमर केयर', 'टीम से बात',
  'ಏಜೆಂಟ್', 'ಮನುಷ್ಯ', 'ಯಾರಾದರೂ', 'ಕಸ್ಟಮರ್ ಕೇರ್', 'ಯಾರ ಜೊತೆ ಮಾತಾಡ',
  'ஏஜென்ட்', 'ஏஜெண்ட்', 'ஆளிடம்', 'மனிதர்', 'யாராவது', 'கஸ்டமர் கேர்', 'ஆள் கிட்ட', 'ஆள்கிட்ட', 'ஆளோட பேச', 'ஒருத்தர் கிட்ட', 'டீம் கிட்ட',
  'ఏజెంట్', 'మనిషి', 'ఎవరితోనైనా', 'కస్టమర్ కేర్', 'ఎవరితో మాట్లాడ',
]);

// Work we cannot quote at the doorstep: insurance claims, flood damage, an engine or gearbox rebuild.
const findComplex = makeList([
  'insurance', 'insurance claim', 'claim insurance', 'flood', 'flooded', 'water went inside', 'water inside the car', 'submerged',
  'engine overhaul', 'engine rebuild', 'rebuild the engine', 'open the whole engine', 'gearbox overhaul', 'gearbox rebuild', 'fire damage', 'burnt car',
  'poora engine', 'engine khol', 'baadh', 'pani andar',
  'इंश्योरेंस', 'बीमा', 'बाढ़', 'पूरा इंजन',
  'ಇನ್ಶೂರೆನ್ಸ್', 'ವಿಮೆ', 'ಪ್ರವಾಹ', 'ಪೂರ್ತಿ ಇಂಜಿನ್',
  'இன்சூரன்ஸ்', 'காப்பீடு', 'வெள்ளம்', 'தண்ணி உள்ள', 'முழு இன்ஜின்',
  'ఇన్సూరెన్స్', 'బీమా', 'వరద', 'పూర్తి ఇంజిన్',
]);

const findComplaint = makeList([
  'complaint', 'complain', 'complaining', 'refund', 'overcharged', 'over charged', 'cheated', 'damaged my',
  'not fixed', 'still not fixed', 'bad service', 'worst service', 'shikayat',
  'never showed up', 'never came', 'did not come', "didn't come", 'didnt come', 'did not turn up', "didn't turn up", 'didnt turn up',
  'no show', 'not shown up', 'mechanic nahi aaya', 'koi nahi aaya', 'मैकेनिक नहीं आया', 'कोई नहीं आया',
  'ಮೆಕ್ಯಾನಿಕ್ ಬರಲಿಲ್ಲ', 'ಯಾರೂ ಬರಲಿಲ್ಲ', 'మెకానిక్ రాలేదు', 'ఎవరూ రాలేదు', // Tamil: whole words, in findMissedVisit
  'शिकायत', 'रिफंड', 'ज़्यादा पैसे', 'ज्यादा पैसे',
  'ಕಂಪ್ಲೇಂಟ್', 'ದೂರು', 'ರಿಫಂಡ್',
  'புகார்', 'கம்ப்ளைன்ட்', 'ரீஃபண்ட்',
  'ఫిర్యాదు', 'కంప్లైంట్', 'రీఫండ్',
]);

// The mechanic never came, as people say it. Whole words only, and always with
// who did not come: a bare "varala" is also "cooling varala" (no cooling) and
// "nahi aaya" is also "samajh nahi aaya" (did not understand).
const findMissedVisit = makeFinder([
  'nobody came', 'no one came', 'noone came', 'nobody turned up', 'no one turned up', 'nobody showed up', 'no one showed up', 'nobody has come', 'no one has come',
  "didn't show up", 'didnt show up', 'did not show up', 'never turned up', 'mechanic never came', 'mechanic not came', 'mechanic not come',
  'mechanic has not come', "mechanic hasn't come", 'mechanic hasnt come', 'mechanic still not come', 'mechanic still not came',
  'mechanic varala', 'mechanic varale', 'mechanic varalai', 'mechanic varalae', 'mechanic innum varala', 'mechanic vandhu illa', 'mechanic vandhe illa',
  'mechanic varavillai', 'mechanic varave illa', 'yaarum varala', 'yarum varala', 'yaarum vandhu illa', 'aal varala',
  'mechanic nahin aaya', 'mechanic nahi aya', 'mechanic aaya hi nahi', 'mechanic abhi tak nahi aaya', 'mistri nahi aaya', 'koi bhi nahi aaya', 'banda nahi aaya', 'aadmi nahi aaya',
  'mechanic barlilla', 'mechanic baralilla', 'mechanic barlila', 'mechanic bandilla', 'mechanic innu barlilla', 'mechanic innu bandilla', 'yaaru barlilla', 'yaru barlilla', 'yaaru bandilla',
  'mechanic raledu', 'mechanic raaledu', 'mechanic raledhu', 'mechanic inka raledu', 'evaru raledu', 'evvaru raledu', 'evaru raaledu',
  'मिस्त्री नहीं आया', 'मैकेनिक आया ही नहीं', 'मैकेनिक अभी तक नहीं आया', 'कोई भी नहीं आया',
  'ಮೆಕಾನಿಕ್ ಬರಲಿಲ್ಲ', 'ಮೆಕ್ಯಾನಿಕ್ ಬಂದಿಲ್ಲ', 'ಮೆಕಾನಿಕ್ ಬಂದಿಲ್ಲ', 'ಮೆಕ್ಯಾನಿಕ್ ಇನ್ನೂ ಬಂದಿಲ್ಲ', 'ಯಾರೂ ಬಂದಿಲ್ಲ',
  // Whole words: "மெக்கானிக் வரல" (did not come) is inside "மெக்கானிக் வரலாமா?" (can the mechanic come?)
  // and "யாரும் வரல" inside "யாரும் வரலாம்" (anyone may come).
  'மெக்கானிக் வரல', 'மெக்கானிக் வரவில்லை', 'யாரும் வரல', 'மெக்கானிக் வரலீங்க', 'மெக்கானிக் வரலைங்க',
  'மெக்கானிக் வரலை', 'மெக்கானிக் இன்னும் வரல', 'மெக்கானிக் இன்னும் வரவில்லை', 'மெக்கானிக் வந்து சேரல', 'மெக்கானிக் வரவே இல்ல', 'யாரும் வரவில்லை', 'யாருமே வரல',
  'మెకానిక్ ఇంకా రాలేదు', 'మెకానిక్ రాలేదండి', 'ఎవ్వరూ రాలేదు', 'ఎవరూ రాలేదండి',
], 'word');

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
  'no', 'nope', 'not now', "don't", 'dont', 'do not', 'cancel', 'nahi', 'nahin', 'mat', 'rehne do', 'not okay', 'not ok', 'not fine',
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

// "Not sure" is not a yes (December 2026: it booked a visit).
const NOT_A_YES = ['not sure', 'not so sure', 'not very sure', 'i am not sure', 'i m not sure', 'im not sure', 'pakka nahi', 'sure nahi', 'pakka nahin', 'gottilla sure', 'sure illa', 'sure ledu'].map(normalize);

// A question anywhere in the line ("ok but how much exactly", "yes, when will he come?"):
// the caller is asking, not agreeing. Never a yes unless they also say "book" (live test,
// 13 Dec 2026: "ok but how much exactly" booked the visit).
const ASKS = /(^|\s)(how much|how many|how long|what|whats|when|why|which|where|kitna|kitne|kitni|kab|kyun|kya|evvalavu|evlo|eppo|eppadi|yen|कितना|कितने|कितनी|कब|क्यों|क्या|எவ்வளவு|எவ்ளோ|எப்போ|எப்ப|ஏன்|என்ன|ಎಷ್ಟು|ಯಾವಾಗ|ಯಾಕೆ|ಏನು|ఎంత|ఎప్పుడు|ఎందుకు|ఏమిటి)(\s|$)/;

/** The caller asked something ("ok but how much exactly"), anywhere in the line. */
function asksSomething(text) {
  return isQuestion(text) || ASKS.test(normalize(text));
}

function detectYesNo(norm, question = false) {
  let text = ` ${norm} `;
  for (const phrase of NOT_A_REFUSAL) text = text.split(` ${phrase} `).join(' ');
  for (const phrase of NOT_A_YES) text = text.split(` ${phrase} `).join(' ');
  text = text.trim();
  const words = text.split(' ');
  // A refusal always wins, so we never book by mistake.
  if (findNo(text) || words.some((w) => NO_WORDS.has(w))) return 'no';
  if (ASKS.test(text) && !findBook(text)) return null;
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

// Indic names match only at the start of a word, with their endings ("ஹிந்தில", "ஹிந்தியில"
// = in Hindi), never inside one: "மஹிந்திரா" (Mahindra) holds "ஹிந்தி" and switched a Tamil call
// to Hindi in a live test (13 Dec 2026).
const LANGUAGE_NAMES = [
  ['en', makeFinder(['english', 'angrezi', 'इंग्लिश', 'अंग्रेज़ी', 'अंग्रेजी', 'ಇಂಗ್ಲಿಷ್', 'ஆங்கிலம்', 'இங்கிலீஷ்', 'ఇంగ్లీష్', 'ఇంగ్లిష్'], 'start')],
  ['hi', makeFinder(['hindi', 'हिंदी', 'हिन्दी', 'ಹಿಂದಿ', 'ஹிந்தி', 'இந்தி', 'హిందీ'], 'start')],
  ['kn', makeFinder(['kannada', 'कन्नड़', 'कन्नड', 'ಕನ್ನಡ', 'கன்னடம்', 'కన్నడ'], 'start')],
  ['ta', makeFinder(['tamil', 'तमिल', 'ತಮಿಳು', 'ತಮಿಳ', 'தமிழ்', 'தமிழ', 'తమిళం', 'తమిళ'], 'start')],
  ['te', makeFinder(['telugu', 'तेलुगु', 'ತೆಲುಗು', 'தெலுங்கு', 'తెలుగు'], 'start')],
];
// Words that start like a language name but are not one: India, Indian, Indira (Tamil),
// "previous" (ಹಿಂದಿನ) and glasses (ಕನ್ನಡಕ) in Kannada.
const NOT_A_LANGUAGE = /^(?:[ஹஇ]ந்திய(?:ா|ன்|ர்|$)|[ஹஇ]ந்திர|ಹಿಂದಿನ|ಕನ್ನಡಕ)/;

/** The one language the caller named ("in English please"), or null. */
function detectLanguageAsked(norm) {
  const named = LANGUAGE_NAMES.filter(([, find]) => find(norm).some((hit) => !NOT_A_LANGUAGE.test(around(norm, hit).word))).map(([id]) => id);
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
  // Which day the visit is ("which day?", "என்னைக்கு?"): the day and date, never how long it takes.
  ['when', makeList([
    'which day', 'what day', 'which date', 'what date', 'when will he come', 'when will the mechanic come', 'when is the mechanic', 'is the mechanic coming', 'mechanic coming', 'when is he coming', 'when is the visit', 'when is my booking', 'what time will',
    'kis din', 'kab aayega', 'kab aaenge', 'kab ayega', 'किस दिन', 'कब आएगा', 'कब आएंगे', 'कौन सी तारीख',
    'yaava dina', 'yavaga barthare', 'ಯಾವ ದಿನ', 'ಯಾವಾಗ ಬರುತ್ತಾರೆ', 'ಯಾವ ತಾರೀಖು',
    'ennaiku', 'ennaikku', 'endha naal', 'eppo varuvaanga', 'என்னைக்கு', 'எந்த நாள்', 'எந்த தேதி', 'எப்போ வருவாங்க', 'எப்ப வருவாங்க',
    'e roju', 'eppudu vastaru', 'ఏ రోజు', 'ఎప్పుడు వస్తారు', 'ఏ తేదీ',
  ])],
  ['fee', makeList([
    'visit fee', 'visiting fee', 'visiting charge', 'inspection fee', '299', 'why fee', 'fee kyu', 'fees kyu', 'फीस', 'चार्ज क्यों', 'ಫೀಸ್', 'ಶುಲ್ಕ', 'கட்டணம்', 'ஃபீஸ்', 'ఫీజు', 'ఛార్జ్',
    // "Is the inspection free?" is a fair question, not a trick: it gets the fee answer.
    // Not a bare "free" ("I am not free tomorrow") or "no charge" ("battery has no charge").
    'for free', 'free of cost', 'is it free', 'inspection free', 'visit free', 'checkup free', 'free inspection', 'free visit',
    'muft', 'मुफ्त', 'ಉಚಿತ', 'இலவச', 'ఉచిత',
  ])],
  // Why the price is what it is: answered from the catalogue's parts and labour (call.js).
  ['why', makeList([
    'why so much', 'why is it so much', 'why is this so much', 'why that much', 'why this much', 'why so expensive', 'why is it so expensive', 'why so costly', 'why is it costly',
    'why so high', 'why is it so high', 'why the price', 'how did you get', 'how did you calculate', 'how is it calculated', 'how do you calculate', 'how did you arrive',
    'price breakdown', 'cost breakdown', 'breakdown of the price', 'breakdown of the cost', 'break up of', 'what is included', 'whats included', 'what does it include',
    'itna kyun', 'itna kyu', 'kyun itna', 'kyu itna', 'itna zyada kyun', 'itna jyada kyu', 'itna mehenga', 'itna mehnga', 'itna mahanga', 'kaise bana', 'kaise calculate',
    'इतना क्यों', 'इतना क्यूं', 'क्यों इतना', 'इतना ज्यादा क्यों', 'इतना महंगा', 'कैसे बना',
    'yaake ishtu', 'yake ishtu', 'yaake eshtu', 'yake eshtu', 'yaak ishtu', 'ishtu yaake', 'eshtu yaake', 'ಯಾಕೆ ಇಷ್ಟು', 'ಇಷ್ಟು ಯಾಕೆ', 'ಯಾಕಿಷ್ಟು',
    'yen ivlo', 'en ivlo', 'yen ivvalavu', 'en ivvalavu', 'ivlo yen', 'ivlo en', 'ஏன் இவ்வளவு', 'ஏன் இவ்ளோ', 'இவ்வளவு ஏன்', 'இவ்ளோ ஏன்',
    'enduku intha', 'endhuku intha', 'enduku inta', 'intha enduku', 'inta enduku', 'ఎందుకు ఇంత', 'ఇంత ఎందుకు',
  ])],
  ['pay', makeList(['payment', 'pay', 'cash', 'upi', 'advance', 'paisa kab', 'पेमेंट', 'भुगतान', 'ಪೇಮೆಂಟ್', 'ಹಣ ಯಾವಾಗ', 'பேமெண்ட்', 'பணம் எப்போ', 'పేమెంట్', 'చెల్లింపు'])],
  ['discount', makeList([
    'discount', 'do it for', 'reduce the price', 'reduce price', 'less price', 'lower price', 'cheaper', 'any offer', 'best price', 'negotiate',
    'kam karo', 'kam kar do', 'thoda kam', 'kam karke', 'kammi pannunga', 'kammi panni', 'koranchu', 'kuraichu', 'kammi', 'kadime', 'taggisi',
    'डिस्काउंट', 'कम कर', 'थोड़ा कम', 'கம்மி', 'குறைச்சு', 'குறைக்க', 'டிஸ்கவுண்ட்', 'ಕಡಿಮೆ ಮಾಡಿ', 'ಡಿಸ್ಕೌಂಟ್', 'తగ్గించండి', 'తగ్గించి', 'డిస్కౌంట్',
  ])],
  ['hours', makeList([
    'what time do you open', 'when do you open', 'opening time', 'opening hours', 'working hours', 'your timings', 'what are your timings', 'open on sunday', 'work on sunday', 'open today',
    'kitne baje khulta', 'kitne baje khulte', 'kitne baje aate', 'kab khulta', 'timing kya hai', 'ethana manikku open', 'eththanai manikku open', 'ethana manikku thirappeenga', 'eththanai manikku thirappeenga',
    'कितने बजे खुलते', 'कब खुलता', 'कब खुलते', 'எத்தனை மணிக்கு திறப்பீங்க', 'எத்தனை மணிக்கு ஓபன்', 'எப்போ ஓபன்', 'ಎಷ್ಟು ಗಂಟೆಗೆ ತೆರೆಯುತ್ತೀರಿ', 'ఎన్ని గంటలకు తెరుస్తారు', 'eppo open', 'evlo neram open', 'timing enna', 'कितने बजे खुलता', 'टाइमिंग', 'எப்போ திறப்பீங்க', 'டைமிங் என்ன', 'ಎಷ್ಟು ಹೊತ್ತಿಗೆ ತೆರೆಯುತ್ತೀರಿ', 'టైమింగ్స్',
  ])],
  ['warranty', makeList(['warranty', 'guarantee', 'guaranty', 'vaaranti', 'gaaranti', 'वारंटी', 'गारंटी', 'வாரண்டி', 'கேரண்டி', 'உத்தரவாதம்', 'ವಾರಂಟಿ', 'ಗ್ಯಾರಂಟಿ', 'వారంటీ', 'గ్యారంటీ'])],
  ['mechanicPhone', makeList([
    'mechanic number', 'mechanic s number', 'mechanics number', 'mechanic phone', 'mechanic contact', 'contact number', 'number of the mechanic', 'call the mechanic',
    'mechanic ka number', 'mechanic oda number', 'mechanic number kudunga', 'मैकेनिक का नंबर', 'मैकेनिक का फोन', 'மெக்கானிக் நம்பர்', 'மெக்கானிக் நம்பர', 'மெக்கானிக் போன்', 'ಮೆಕ್ಯಾನಿಕ್ ನಂಬರ್', 'మెకానిక్ నంబర్',
  ])],
  ['details', makeList([
    'whatsapp', 'whats app', 'send me the details', 'send the details', 'send details', 'sms', 'text me', 'message me', 'details bhejo', 'details anuppunga',
    'वॉट्सऐप', 'व्हाट्सएप', 'डिटेल्स भेज', 'வாட்ஸ்அப்', 'வாட்ஸப்', 'டீடெயில்ஸ் அனுப்பு', 'ವಾಟ್ಸಾಪ್', 'వాట్సాప్',
  ])],
  ['callback', makeList([
    'call me back', 'call back later', 'call me later', 'busy now', 'i am busy', 'i m busy', 'im busy', 'in a meeting', 'not a good time',
    'baad mein call', 'baad me call', 'busy hoon', 'busy hu', 'apram call', 'appuram call', 'appuram koopdunga', 'busy ah irukken', 'busy aa irukken',
    'बाद में कॉल', 'बिज़ी हूँ', 'बिजी हूं', 'அப்புறம் கூப்பிடு', 'அப்புறம் கால்', 'பிஸியா இருக்கேன்', 'பிசியா இருக்கேன்', 'ಆಮೇಲೆ ಕಾಲ್', 'ಬ್ಯುಸಿ', 'తర్వాత కాల్', 'బిజీగా',
  ])],
  ['later', makeList([
    'let me ask', 'ask my wife', 'ask my husband', 'ask my father', 'ask at home', 'i will call you', 'i ll call you', 'i will call back', 'i ll call back',
    'will confirm later', 'confirm later', 'i will let you know', 'sochke', 'soch ke', 'puchke', 'pooch ke', 'yosichu', 'yosichittu', 'kettuttu sollren', 'veetla kettu',
    'सोच के', 'सोचकर', 'पूछ के', 'पूछकर', 'यோசிச்சு', 'யோசிச்சிட்டு', 'கேட்டுட்டு சொல்றேன்', 'வீட்ல கேட்டு', 'ಯೋಚಿಸಿ', 'ಕೇಳಿ ಹೇಳ್ತೀನಿ', 'ఆలోచించి', 'అడిగి చెప్తా',
  ])],
  ['final', makeList(['how much exactly', 'exactly how much', 'exact price', 'exact cost', 'exact amount', 'final amount', 'final price', 'extra charge', 'hidden charge', 'more than this', 'price change', 'zyada paisa', 'फाइनल', 'ज़्यादा पैसे', 'ಅಂತಿಮ ಬೆಲೆ', 'ಹೆಚ್ಚು ಹಣ', 'இறுதி விலை', 'கூடுதல் பணம்', 'తుది ధర', 'ఎక్కువ డబ్బు'])],
  ['time', makeList(['how long', 'how much time', 'kitna time', 'kitni der', 'kitna samay', 'कितना समय', 'कितनी देर', 'ಎಷ್ಟು ಸಮಯ', 'ಎಷ್ಟು ಹೊತ್ತು', 'எவ்வளவு நேரம்', 'ఎంత సమయం', 'ఎంత సేపు'])],
  ['pickup', makeList(['pick up the car', 'pickup', 'take the car', 'workshop', 'le jaoge', 'le jayenge', 'वर्कशॉप', 'ले जाएंगे', 'ವರ್ಕ್‌ಶಾಪ್', 'ತೆಗೆದುಕೊಂಡು ಹೋಗ', 'வொர்க்ஷாப்', 'எடுத்துட்டு போவீங்களா', 'వర్క్‌షాప్', 'తీసుకెళ్తారా'])],
  ['garages', makeList(['which garage', 'who are the garages', 'trust', 'reliable', 'genuine', 'kaun sa garage', 'भरोसा', 'कौन सा गैराज', 'ನಂಬಿಕೆ', 'ಯಾವ ಗ್ಯಾರೇಜ್', 'நம்பலாமா', 'எந்த கேரேஜ்', 'నమ్మకం', 'ఏ గ్యారేజ్'])],
  ['about', makeList([
    'are you a robot', 'are you a bot', 'are you human', 'are you a human', 'are you real', 'are you ai', 'are you an ai', 'is this a robot', 'is this ai',
    'is this a recording', 'who is this', 'who are you', 'who is speaking', 'what is your name', 'whats your name', 'your name',
    'kaun bol raha', 'kaun bol rahi', 'aap kaun', 'robot ho', 'कौन बोल रहा', 'कौन बोल रही', 'आप कौन', 'रोबोट',
    'ನೀವು ಯಾರು', 'ಯಾರು ಮಾತಾಡ್ತಿರೋದು', 'ರೋಬೋಟ್', 'நீங்க யாரு', 'நீங்கள் யார்', 'யார் பேசுறது', 'ரோபோ',
    'మీరు ఎవరు', 'ఎవరు మాట్లాడుతున్నారు', 'రోబో',
    // Live test, 13 Dec 2026: "sorry, who's talking?", "யாரு நீங்க", "உன்னோட பேரு என்ன".
    'who is talking', 'who s talking', 'whos talking', 'who am i talking to', 'who is calling', 'who s this', 'whos this',
    'yaaru neenga', 'yaru neenga', 'neenga yaaru', 'neenga yaru', 'yaaru pesurathu', 'yaaru pesuradhu', 'yaaru pesura', 'yar pesuradhu',
    'unoda peru', 'unnoda peru', 'un peru', 'unga peru', 'ungaloda peru', 'ungal peyar', 'peru enna',
    'யாரு நீங்க', 'யார் நீங்க', 'நீங்க யார்', 'யாரு பேசுறது', 'யாரு பேசுற', 'யார் பேசுறீங்க',
    'உன்னோட பேரு', 'உன் பேரு', 'உன் பெயர்', 'உங்க பேரு', 'உங்க பெயர்', 'உங்கள் பெயர்', 'பேரு என்ன', 'பெயர் என்ன',
    'aapka naam', 'tumhara naam', 'kaun hai', 'आपका नाम', 'तुम्हारा नाम', 'कौन है', 'कौन बात कर',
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
const DAY_WORDS = [
  [2, ['day after tomorrow', 'day after', 'parso', 'परसों', 'ನಾಡಿದ್ದು', 'நாளை மறுநாள்', 'நாளன்னைக்கு', 'ఎల్లుండి']],
  [1, ['tomorrow', 'kal', 'कल', 'ನಾಳೆ', 'naale', 'நாளை', 'நாளைக்கு', 'naalaiku', 'రేపు', 'repu']],
  [0, ['today', 'aaj', 'आज', 'ಇಂದು', 'ಇವತ್ತು', 'ivattu', 'இன்னைக்கு', 'இன்று', 'innaiku', 'ఈరోజు', 'eeroju']],
];
const DAY_LISTS = DAY_WORDS.map(([day, words]) => [day, makeList(words)]);
const findDayAt = makeFinder(DAY_WORDS.flatMap(([, words]) => words));
// A day that has gone ("yesterday", "நேற்று", "நேத்து"): never bookable; the caller is told so.
// Hindi "kal" means yesterday and tomorrow, so it is left to the day list (tomorrow).
const findPastAt = makeFinder([
  'yesterday', 'day before yesterday', 'last night', 'last week', 'ninne', 'nethu', 'nethiku', 'netru', 'nethikku', 'ninna',
  'ನಿನ್ನೆ', 'நேற்று', 'நேத்து', 'நேத்திக்கு', 'நேற்றைக்கு', 'నిన్న', 'पिछले हफ्ते', 'पिछले हफ़्ते',
]);
// A day of the week ("Friday", "வெள்ளிக்கிழமை"): 0 Sunday to 6 Saturday. The call turns it into days from today.
const WEEKDAY_LISTS = [
  [0, makeList(['sunday', 'ravivar', 'रविवार', 'संडे', 'ಭಾನುವಾರ', 'ஞாயிற்றுக்கிழமை', 'ஞாயிறு', 'சண்டே', 'ఆదివారం', 'సండే'])],
  [1, makeList(['monday', 'somvar', 'सोमवार', 'मंडे', 'ಸೋಮವಾರ', 'திங்கட்கிழமை', 'திங்கள்', 'மண்டே', 'సోమవారం', 'మండే'])],
  [2, makeList(['tuesday', 'mangalvar', 'मंगलवार', 'ಮಂಗಳವಾರ', 'செவ்வாய்க்கிழமை', 'செவ்வாய்', 'டியூஸ்டே', 'మంగళవారం'])],
  [3, makeList(['wednesday', 'budhvar', 'बुधवार', 'ಬುಧವಾರ', 'புதன்கிழமை', 'புதன்', 'வெட்னஸ்டே', 'బుధవారం'])],
  [4, makeList(['thursday', 'guruvar', 'गुरुवार', 'ಗುರುವಾರ', 'வியாழக்கிழமை', 'வியாழன்', 'தர்ஸ்டே', 'గురువారం'])],
  [5, makeList(['friday', 'shukravar', 'शुक्रवार', 'फ्राइडे', 'ಶುಕ್ರವಾರ', 'ಫ್ರೈಡೇ', 'வெள்ளிக்கிழமை', 'வெள்ளி', 'ஃப்ரைடே', 'ப்ரைடே', 'శుక్రవారం', 'ఫ్రైడే'])],
  [6, makeList(['saturday', 'shanivar', 'शनिवार', 'ಶನಿವಾರ', 'சனிக்கிழமை', 'சனி', 'சாட்டர்டே', 'శనివారం'])],
];
// A clock time ("5 o'clock", "5 baje", "5 மணி", "5 pm"): which part of the day it falls in.
const HOUR_RE = /(?:^|\D)(\d{1,2})(?:\s\d{2})?\s*(o\s?clock|oclock|baje|pm|am|बजे|ಗಂಟೆ|ಗಂಟೆಗೆ|மணி|மணிக்கு|ஓ கிளாக்|గంటలకు|గంటకు)/;
/** The hour said ("4:30 pm" -> 16), on the 24-hour clock, or null. */
function hourOf(norm) {
  const m = HOUR_RE.exec(norm);
  if (!m) return null;
  let h = Number(m[1]);
  if (h < 1 || h > 23) return null;
  if (m[2] === 'pm' && h < 12) h += 12;
  else if (m[2] !== 'am' && h <= 7) h += 12; // "5 o'clock" for a car visit means 5 in the evening
  return h;
}
/** Which part of the day an hour falls in: slots start 9, 11 (morning), 13, 15 (afternoon), 17 (evening). */
function hourPart(norm) {
  const h = hourOf(norm);
  if (h === null) return null;
  if (h < 13) return 'morning';
  if (h < 17) return 'afternoon';
  return 'evening';
}
const PART_LISTS = [
  ['morning', makeList(['morning', 'subah', 'सुबह', 'ಬೆಳಿಗ್ಗೆ', 'ಬೆಳಗ್ಗೆ', 'காலை', 'kaalai', 'ఉదయం', 'podduna'])],
  ['afternoon', makeList(['afternoon', 'dopahar', 'दोपहर', 'ಮಧ್ಯಾಹ್ನ', 'மதியம்', 'madhiyam', 'మధ్యాహ్నం'])],
  ['evening', makeList(['evening', 'shaam', 'sham', 'शाम', 'ಸಂಜೆ', 'sanje', 'மாலை', 'சாயங்காலம்', 'saayangalam', 'సాయంత్రం', 'sayantram'])],
];
const findLater = makeList([
  'other time', 'another time', 'different time', 'later', 'not available', 'not free', 'some other time', 'dusra time', 'baad mein',
  'दूसरा टाइम', 'बाद में', 'ಬೇರೆ ಸಮಯ', 'ಆಮೇಲೆ', 'வேற நேரம்', 'அப்புறம்', 'వేరే సమయం', 'తర్వాత',
]);

function namesPastLast(norm) {
  const last = (hits) => hits.reduce((at, h) => Math.max(at, h.at), -1);
  const past = last(findPastAt(norm));
  return past >= 0 && past > last(findDayAt(norm));
}

function detectIntents(norm, step) {
  const change = !!findChange(withoutProblemPhrases(norm));
  const timeDay = (DAY_LISTS.find(([, find]) => find(norm)) || [null])[0];
  const timePart = (PART_LISTS.find(([, find]) => find(norm)) || [null])[0] || hourPart(norm);
  const timeWeekday = (WEEKDAY_LISTS.find(([, find]) => find(norm)) || [null])[0];
  return {
    change,
    changeWhat: !change ? null : findProblemWord(norm) ? 'problem' : findAreaWord(norm) ? 'area' : findCarWord(norm) ? 'car' : null,
    addProblem: saysAlso(norm),
    goBack: !!findBack(norm),
    faq: (FAQ_LISTS.find(([, find]) => find(norm)) || [null])[0],
    offTopic: !!findOffTopic(norm) || !!findAttack(norm),
    attack: !!findAttack(norm),
    frustrated: !!findFrustrated(norm),
    // Times only matter once a time has been offered (one time, or a list of times).
    timeDay: step === 'choose' || step === 'pickTime' ? timeDay : null,
    timePart: step === 'choose' || step === 'pickTime' ? timePart : null,
    timeWeekday: (step === 'choose' || step === 'pickTime') && timeDay === null ? timeWeekday : null,
    otherTime: step === 'choose' && !!findLater(norm),
    timeHour: step === 'choose' || step === 'pickTime' ? hourOf(norm) : null,
    // A time said before any offer ("…can someone come tomorrow morning"): kept for the first offer.
    timeAsked: timeDay !== null || timePart ? { day: timeDay, part: timePart, hour: hourOf(norm) } : null,
    // A day that has gone, on the offer or the list of times; the day named last is the one
    // meant: "not today, yesterday" is the past, "not yesterday, tomorrow" is tomorrow.
    timePast: (step === 'choose' || step === 'pickTime') && namesPastLast(norm),
  };
}

/* ---------- the car's model year ---------- */

// Digits as some speech engines write them in Indian scripts: "२०१९", "௨௦௧௯".
const DIGIT_ZEROS = [0x0966, 0x0be6, 0x0c66, 0x0ce6]; // Devanagari, Tamil, Telugu, Kannada
const asciiDigits = (s) =>
  s.replace(/[०-९௦-௯౦-౯೦-೯]/g, (d) => {
    const code = d.codePointAt(0);
    return String(code - DIGIT_ZEROS.find((zero) => code >= zero && code <= zero + 9));
  });
const MODEL_WORDS = new Set(['model', 'modal', 'make', 'मॉडल', 'मोडल', 'ಮಾಡೆಲ್', 'ಮಾಡಲ್', 'மாடல்', 'మోడల్']);
const YEAR_WORDS = new Set(['year', 'saal', 'साल', 'ವರ್ಷ', 'வருஷம்', 'வருடம்', 'సంవత్సరం']);
// "Rs 2000", "2000 rupees", "2015 km": a number with money or a unit next to it is not a year.
const NOT_YEAR_BEFORE = new Set(['rs', 'inr', 'rupees', 'price', 'cost', 'costs', 'pay', 'paid', 'charge', 'charged', 'fee', 'fees', 'rate', 'number', 'pin', 'pincode']);
const NOT_YEAR_AFTER = new Set([
  'rs', 'rupees', 'rupee', 'rupaye', 'rupay', 'rupya', 'rupaiya', 'bucks', 'inr', 'only', 'km', 'kms', 'kilometer', 'kilometers', 'kilometre', 'kilometres',
  'hours', 'hour', 'hrs', 'hr', 'minutes', 'mins', 'min', 'kg', 'cc', 'rpm', 'ml', 'litre', 'litres', 'liter', 'liters',
  'रुपये', 'रुपए', 'रूपये', 'रुपया', 'किलोमीटर', 'ರೂಪಾಯಿ', 'ರೂ', 'ரூபாய்', 'ரூபா', 'ரூ', 'రూపాయలు', 'రూపాయి', 'రూ',
]);

// "80000 km", "45,000 kilometres", "1,20,000 km": a distance, never a year, and
// never a reason to drop the year said next to it ("Swift 2019 80000 km").
const DISTANCE_WORDS = new Set(['km', 'kms', 'kilometer', 'kilometers', 'kilometre', 'kilometres']);
const DISTANCE_STEMS = ['किलोमीटर', 'किमी', 'ಕಿಲೋಮೀಟರ್', 'ಕಿಮೀ', 'கிலோமீட்டர்', 'கிமீ', 'కిలోమీటర్', 'కిమీ'];
const isDistance = (w) => DISTANCE_WORDS.has(w) || DISTANCE_STEMS.some((stem) => w.startsWith(stem));
// Car names that end in a number ("i 20", "xuv 700", "xl 6"): that number is not "20 model".
const NUMBERED_NAMES = new Set(
  CARS.flatMap((c) => [...c.aliases, ...(c.weakAliases || [])]).map(normalize).filter((a) => /\s\d+$/.test(a)),
);

/**
 * The car's model year, or null: "2019", "2019 model", "model 2019", and
 * "19 model" / "model 19" / "year 19". A bare two-digit number never counts.
 * Years run from 1980 to next year in India time (pricing.latestModelYear,
 * the same bound the quote uses). A year said with "model" or "year" always
 * counts. Any other year is skipped when it has money or a unit next to it
 * ("Rs 2000", "2015 km"), or when it is part of a phone-like run of digits:
 * three or more groups ("080 2019 4567"), or a neighbour of four or more
 * digits that is not a year itself ("2019 4567"). A short number beside it is
 * fine ("Alto 800 2015", "i 20 2018"), and so is a distance ("Swift 2019
 * 80000 km"). A year said with "model" wins; otherwise the last one said.
 */
function detectYear(norm, now = new Date()) {
  const latest = latestModelYear(now);
  const words = asciiDigits(String(norm || '')).split(' ').filter(Boolean);
  const isNumber = (w) => /^\d+$/.test(w || '');
  const isYear = (w) => /^\d{4}$/.test(w || '') && Number(w) >= 1980 && Number(w) <= latest;

  // The digits of a distance: "80000" in "80000 km", "45 000" in "45,000 km".
  const distance = new Set();
  words.forEach((w, i) => {
    if (!isDistance(w) || !isNumber(words[i - 1])) return;
    if (words[i - 1].length >= 4) return distance.add(i - 1);
    for (let j = i - 1; j >= 0 && /^\d{1,3}$/.test(words[j]); j--) distance.add(j);
  });
  const digits = (i) => isNumber(words[i]) && !distance.has(i);
  const phoneLike = (i) => {
    let from = i;
    let to = i;
    while (digits(from - 1)) from--;
    while (digits(to + 1)) to++;
    if (to - from + 1 >= 3) return true;
    return [i - 1, i + 1].some((j) => digits(j) && words[j].length >= 4 && !isYear(words[j]));
  };

  let tagged = null;
  let bare = null;
  words.forEach((w, i) => {
    if (distance.has(i)) return;
    const before = words[i - 1];
    const after = words[i + 1];
    const withModel = MODEL_WORDS.has(before) || MODEL_WORDS.has(after) || YEAR_WORDS.has(before);
    if (/^\d{4}$/.test(w)) {
      if (!isYear(w)) return;
      if (withModel) tagged = Number(w);
      else if (!NOT_YEAR_BEFORE.has(before) && !NOT_YEAR_AFTER.has(after) && !phoneLike(i)) bare = Number(w);
    } else if (/^\d{2}$/.test(w) && withModel) {
      if (NUMBERED_NAMES.has(`${before} ${w}`) || NUMBERED_NAMES.has(`${words[i - 2]} ${before} ${w}`)) return; // "i 20 model"
      const year = Number(w) + (Number(w) >= 80 ? 1900 : 2000);
      if (year <= latest) tagged = year;
    }
  });
  return tagged ?? bare;
}

/* ---------- asking what it costs ---------- */

// "How much time", "kitna time", "ಎಷ್ಟು ಹೊತ್ತು": about time or distance, not money.
const findTimeAsk = makeFinder([
  'how much time', 'how much longer', 'kitna time', 'kitni der', 'kitna samay', 'kitne din', 'kitne baje', 'kitna door', 'kitni door', 'kitna dur', 'kitni dur',
  'evlo neram', 'evvalavu neram', 'evlo naal', 'evlo time', 'evlo dooram', 'eshtu hottu', 'eshtu hottige', 'eshtu samaya', 'eshtu time', 'eshtu dina', 'eshtu dura', 'eshtu gantege',
  'entha sepu', 'enthasepu', 'entha samayam', 'entha time', 'entha dooram',
  'कितना समय', 'कितनी देर', 'कितना टाइम', 'कितने दिन', 'कितने बजे', 'कितनी दूर', 'कितना दूर',
  'ಎಷ್ಟು ಸಮಯ', 'ಎಷ್ಟು ಹೊತ್ತ', 'ಎಷ್ಟೊತ್ತ', 'ಎಷ್ಟು ಟೈಮ್', 'ಎಷ್ಟು ದಿನ', 'ಎಷ್ಟು ಗಂಟೆ', 'ಎಷ್ಟು ದೂರ',
  'எவ்வளவு நேரம்', 'எவ்ளோ நேரம்', 'எவ்வளவு டைம்', 'எவ்ளோ டைம்', 'எத்தனை நாள்', 'எவ்வளவு தூரம்', 'எவ்ளோ தூரம்',
  'ఎంత సమయం', 'ఎంత సేపు', 'ఎంతసేపు', 'ఎంత టైమ్', 'ఎన్ని రోజులు', 'ఎంత దూరం',
], 'start');
const findPriceAsk = makeFinder([
  'how much', 'cost', 'costs', 'costing', 'price', 'prices', 'pricing', 'rate', 'rates', 'charges', 'what do you charge', 'how much do you charge',
  'estimate', 'quote', 'quotation',
  'kitna', 'kitne', 'kitni', 'kitne paise', 'kya rate', 'daam', 'dam kya', 'kimat', 'keemat', 'kharcha', 'kharch',
  'evlo', 'evvalavu', 'evalavu', 'yevlo', 'evalo', 'vilai', 'enna rate', 'selavu',
  'eshtu', 'estu', 'yeshtu', 'eshtagutte', 'bele', 'kharchu', 'entha', 'enta', 'yentha', 'dhara',
  'कितना', 'कितने', 'कितनी', 'कीमत', 'दाम', 'रेट', 'खर्चा', 'खर्च', 'प्राइस',
  'ಎಷ್ಟ', 'ಬೆಲೆ', 'ರೇಟ್', 'ಖರ್ಚು', 'எவ்வளவ', 'எவ்ளோ', 'விலை', 'ரேட்', 'செலவு', 'ఎంత', 'ధర', 'రేటు', 'రేట్', 'ఖర్చు',
], 'start');

/** The caller asks what the work costs, in any of the five languages. Separate from the FAQ answers. */
function detectAsksPrice(norm) {
  let text = String(norm || '');
  for (const h of findTimeAsk(text)) {
    const end = h.end + text.slice(h.end).match(/^\S*/)[0].length;
    text = text.slice(0, h.at) + ' '.repeat(end - h.at) + text.slice(end);
  }
  return findPriceAsk(text).length > 0;
}

/* ---------- in Bengaluru or not ---------- */

// More spellings of Bengaluru than the city list has (scripts/build-cities.js
// writes that list), and word stems so "ಬೆಂಗಳೂರಲ್ಲಿ", "பெங்களூருல" match.
const MORE_BENGALURU = [
  'blr', 'bengalooru', 'bangaluru', 'bengalore', 'bangalor', 'ಬೆಂಗಳೂರ', 'ಬೆಂಗ್ಳೂರ', 'बेंगलूरु', 'बेंगलुरू', 'बंगलौर', 'बंगलोर', 'பெங்களூர', 'பெங்களுர', 'బెంగళూర', 'బెంగుళూర',
];
// Places we do not serve. The same list as OTHER_CITY in server/call.js, plus
// towns around Bengaluru and other states.
const OTHER_PLACES = [
  'nashik', 'nagpur', 'ghaziabad', 'faridabad', 'madurai', 'trichy', 'tiruchi', 'salem', 'warangal', 'vijayawada', 'vizag', 'visakhapatnam', 'surat',
  'vadodara', 'rajkot', 'jaipur', 'lucknow', 'kanpur', 'varanasi', 'agra', 'patna', 'ranchi', 'bhopal', 'indore', 'raipur', 'chandigarh', 'ludhiana',
  'amritsar', 'dehradun', 'trivandrum', 'thiruvananthapuram', 'goa', 'bhubaneswar', 'guwahati', 'mysore', 'mysuru', 'mangalore', 'mangaluru', 'hubli',
  'belgaum', 'belagavi', 'nellore', 'tirupati', 'guntur', 'kozhikode', 'calicut', 'thrissur', 'jodhpur', 'udaipur', 'meerut', 'allahabad', 'prayagraj',
  'hosur', 'tumkur', 'tumakuru', 'mandya', 'kolar', 'ramanagara', 'chikkaballapur', 'davangere', 'davanagere', 'shimoga', 'shivamogga', 'udupi', 'hassan',
  'chitradurga', 'bellary', 'ballari', 'gulbarga', 'kalaburagi', 'bidar', 'vellore', 'krishnagiri',
  'kerala', 'tamil nadu', 'tamilnadu', 'andhra', 'andhra pradesh', 'telangana', 'maharashtra', 'gujarat', 'rajasthan', 'punjab', 'haryana',
  'uttar pradesh', 'bihar', 'odisha', 'orissa', 'west bengal', 'madhya pradesh', 'assam',
  'लखनऊ', 'जयपुर', 'पटना', 'भोपाल', 'इंदौर', 'चंडीगढ', 'कानपुर', 'नागपुर', 'मदुरै', 'केरल', 'महाराष्ट्र', 'गुजरात', 'राजस्थान', 'बिहार',
  'மதுரை', 'திருச்சி', 'சேலம்', 'திருநெல்வேலி', 'ஓசூர்', 'கேரளா', 'கேரளம்', 'ஆந்திரா',
  'ಮೈಸೂರು', 'ಮಂಗಳೂರು', 'ಹುಬ್ಬಳ್ಳಿ', 'ಬೆಳಗಾವಿ', 'ಹೊಸೂರು', 'ತುಮಕೂರು', 'ಮಂಡ್ಯ', 'ಕೋಲಾರ', 'ಹಾಸನ', 'ಶಿವಮೊಗ್ಗ', 'ದಾವಣಗೆರೆ', 'ಉಡುಪಿ', 'ಕೇರಳ',
  'విజయవాడ', 'విశాఖ', 'వరంగల్', 'తిరుపతి', 'గుంటూరు', 'కేరళ', 'తెలంగాణ', 'ఆంధ్ర',
];
const cityFinders = (catalogue.cities || []).map((c) => ({ city: c.id, hits: makeFinder([...c.aliases, ...(c.id === 'bengaluru' ? MORE_BENGALURU : [])]) }));
const findOtherPlace = makeFinder(OTHER_PLACES);
const areaFinders = catalogue.areas.map((a) => ({ city: a.city, hits: makeFinder(a.aliases) }));

// "Not in Bangalore", "outside Bangalore", "Bangalore la illa", "बैंगलोर से बाहर".
const OUTSIDE_BEFORE = /(^|\s)(not in|not at|not from|not|outside|outside of|out of|far from|away from|t in|t)\s+$/;
const OUTSIDE_AFTER = new Set([
  'illa', 'illai', 'alla', 'kaadu', 'kadu', 'ledu', 'nahi', 'nahin', 'nai', 'bahar', 'baahar', 'veliya', 'veliye', 'horage', 'horagade', 'bayata', 'outside',
  'नहीं', 'नही', 'बाहर', 'ಇಲ್ಲ', 'ಅಲ್ಲ', 'ಹೊರಗೆ', 'ಹೊರಗಡೆ', 'இல்ல', 'இல்லை', 'அல்ல', 'வெளியே', 'வெளிய', 'లేదు', 'లేను', 'కాదు', 'బయట',
]);
const PLACE_LINKS = new Set(['me', 'mein', 'mai', 'se', 'ke', 'ka', 'la', 'le', 'lo', 'alli', 'nalli', 'ku', 'kku', 'ki', 'ni', 'inda', 'nundi', 'में', 'मे', 'से', 'के', 'का']);
// "Hosur Road", "Tumkur Road", "Old Madras Road" are roads in Bengaluru, not other towns.
const ROAD_AFTER = /^\S*\s+(road|rd|ರಸ್ತೆ|ರೋಡ್|रोड|ரோடு|ரோட்|రోడ్|రోడ్డు)(\s|$)/;

// Only "not" words and endings that no place name has: the next word is often
// an area ("bangalore koramangala", "பெங்களூர் கோரமங்கல").
const PLACE_NOT_ENDINGS = [KANNADA_NOT_ENDING, TELUGU_NOT_ENDING, /^[a-z]{2,}(illa|ledu|ledhu)$/];

function saidOutside(norm, hit) {
  if (OUTSIDE_BEFORE.test(norm.slice(0, hit.at))) return true;
  const { next, then } = around(norm, hit);
  const isOut = (w) => !!w && (OUTSIDE_AFTER.has(w) || NOT_AFTER_WORDS.has(w) || PLACE_NOT_ENDINGS.some((re) => re.test(w)));
  return isOut(next) || (PLACE_LINKS.has(next) && isOut(then));
}

// A place is where the caller (or the car) is only when they say so. Before
// the place, in English: "I am in", "I'm from", "located in", "here in",
// "my car is at", "location:". Always with "in"/"at"/"from", so "I am going
// to Mysore" is not one. Hindi, Kannada, Tamil and Telugu say it after the
// place (PLACE_LINK_WORDS, I_AM_THERE below), so "मैं जयपुर जा रहा हूं" is not one either.
const PLACE_CUE_BEFORE = new RegExp(
  '(^|\\s)(?:(?:i am|i m|im|we are|we re|i am staying|i m staying|we are staying|i stay|we stay|i am living|i m living|i live|we live|' +
    'i am calling|calling|located|based|here|currently|car is|car s|car is parked|vehicle is|parked)\\s+(?:in|at|near|around|from)' +
    '|(?:my location|location|my address|address|my area|area)(?:\\s+is)?)\\s+(?:the\\s+)?$',
);
// "Swift in Koramangala", "my car at HSR": the car's name or "car" right before in/at/near.
const CAR_THEN_IN = /(?:^|\s)((?:\S+\s+){0,2}\S+)\s+(?:is\s+|s\s+)?(?:parked\s+)?(?:in|at|near)\s+$/;
const CAR_WORDS = new Set(['car', 'vehicle', 'gaadi', 'gadi', 'vandi', 'bandi', 'kaar', 'गाडी', 'कार', 'ಕಾರು', 'ಗಾಡಿ', 'கார்', 'வண்டி', 'కారు', 'బండి']);
// After the place (Hindi, Kannada, Tamil, Telugu): an optional "in"/"from", then "I am" / "we are".
const PLACE_LINK_WORDS = new Set(['la', 'le', 'il', 'lo', 'alli', 'nalli', 'dalli', 'mein', 'me', 'mai', 'se', 'में', 'मे', 'से']);
const I_AM_THERE = new Set([
  'irukken', 'iruken', 'irukkom', 'irukom', 'irukkiren', 'irukkaen', 'irukkenga', 'hoon', 'hu', 'hun', 'hoo',
  'iddini', 'idini', 'iddeeni', 'ideeni', 'iddivi', 'iddevi', 'irtini', 'iddene', 'unnanu', 'unna', 'unnamu', 'unnam', 'untanu',
  'இருக்கேன்', 'இருக்கோம்', 'இருக்கிறேன்', 'இருக்கேங்க', 'हूं', 'हु', 'हूँ', 'ಇದ್ದೀನಿ', 'ಇದ್ದೇನೆ', 'ಇದ್ದೀವಿ', 'ಇದ್ದೇವೆ', 'ಇರ್ತೀನಿ',
  'ఉన్నాను', 'ఉన్నా', 'ఉన్నాము', 'ఉన్నాం', 'ఉంటాను',
]);
// "...the car is there" (only when the car was named): "gaadi Koramangala mein hai".
const CAR_IS_THERE = new Set(['irukku', 'iruku', 'hai', 'khadi', 'padi', 'ide', 'undi', 'இருக்கு', 'है', 'खडी', 'पडी', 'ಇದೆ', 'ఉంది']);
// Words that may stand around a place in a bare answer: "in Koramangala", "it is Chennai", "Chennai la".
const BARE_WORDS = new Set([
  'in', 'at', 'near', 'the', 'area', 'side', 'city', 'from', 'only', 'just', 'yes', 'yeah', 'ya', 'no', 'sir', 'madam', 'ji', 'haan', 'its', 'it', 'is', 's',
  'this', 'here', 'there', 'please', 'layout', 'nagar', 'road', 'la', 'le', 'lo', 'alli', 'nalli', 'mein', 'me', 'se', 'में', 'से',
]);

const wordStartOf = (text, at) => text.lastIndexOf(' ', at - 1) + 1;
const wordEndOf = (text, end) => end + text.slice(end).match(/^\S*/)[0].length;

/** Every place named, with where its words start and end; roads named after towns ("Hosur Road") left out. */
function placeMentions(text) {
  const out = [];
  const add = (h, city, kind) => {
    if (kind !== 'area' && city !== 'bengaluru' && ROAD_AFTER.test(text.slice(h.at))) return;
    out.push({ at: h.at, from: wordStartOf(text, h.at), to: wordEndOf(text, h.end), city, kind, outside: saidOutside(text, h) });
  };
  for (const { city, hits } of cityFinders) for (const h of hits(text)) add(h, city, 'city');
  for (const h of findOtherPlace(text)) add(h, 'other', 'city');
  for (const { city, hits } of areaFinders) for (const h of hits(text)) add(h, city, 'area');
  return out.sort((a, b) => a.from - b.from);
}

/** Nothing but place names and small words: a bare answer to "where is the car?". */
function bareAnswer(text, places) {
  let rest = text;
  for (const p of [...places].sort((a, b) => b.from - a.from)) rest = rest.slice(0, p.from) + ' ' + rest.slice(p.to);
  return rest.split(' ').filter(Boolean).every((w) => BARE_WORDS.has(w));
}

/** "I am in <place>", "<place> la irukken", "Swift in <place>": the place is where the caller or car is. */
function saidBeingThere(text, from, to, carSaid) {
  const before = text.slice(0, from);
  if (PLACE_CUE_BEFORE.test(before)) return true;
  const m = CAR_THEN_IN.exec(before);
  if (m && (CAR_WORDS.has(m[1].split(' ').pop()) || detectCar(m[1]))) return true;
  const words = text.slice(to).trim().split(' ');
  // Right after the place ("சென்னையில இருக்கேன்"), or after "in"/"from" and at most one word ("mein rehta hoon").
  const near = PLACE_LINK_WORDS.has(words[0]) ? words.slice(1, 3) : words.slice(0, 1);
  return near.some((w) => I_AM_THERE.has(w) || (carSaid && CAR_IS_THERE.has(w)));
}

/**
 * Where the caller is, as far as service goes: { city: 'bengaluru' } for
 * Bengaluru or one of its areas we know, { city: <id> } for another city in
 * the catalogue, { city: 'other' } for "not in Bangalore", "outside
 * Bangalore" or a town or state we do not serve; null when no place is named
 * clearly. A place counts only when it is the whole answer ("Koramangala",
 * "Andheri Mumbai"), when the caller says they or the car are there ("I am in
 * Chennai", "Madurai la irukken", "Swift in Koramangala"), or when it is "not
 * in Bangalore". Travel ("going to Mysore tomorrow") and other people ("my
 * brother in Chennai") are null, and so is an area we do not know ("I am in
 * Kengeri"), which may well be in Bengaluru. Places named one after another
 * share their cue ("I am in Indiranagar, Lucknow"); a city named beats an
 * area, and of several the last one counts.
 */
function detectServiceArea(norm) {
  const text = String(norm || '');
  const places = placeMentions(text);
  if (!places.length) return null;
  const bare = bareAnswer(text, places);
  const carSaid = !!detectCar(text) || text.split(' ').some((w) => CAR_WORDS.has(w));
  // A run of places with nothing between them shares one cue.
  const runs = [];
  for (const p of places) {
    const run = runs[runs.length - 1];
    if (run && /^\s*$/.test(text.slice(run.to, p.from))) {
      run.places.push(p);
      run.to = Math.max(run.to, p.to);
    } else runs.push({ from: p.from, to: p.to, places: [p] });
  }
  const counted = runs.flatMap((run) => {
    const said = bare || saidBeingThere(text, run.from, run.to, carSaid);
    return run.places.filter((p) => (p.city === 'bengaluru' && p.outside) || (said && !p.outside));
  });
  const cities = counted.filter((p) => p.kind === 'city');
  const pool = cities.length ? cities : counted;
  if (!pool.length) return null;
  const last = pool.reduce((a, b) => (b.at > a.at ? b : a));
  return { city: last.city === 'bengaluru' && last.outside ? 'other' : last.city };
}

/* ---------- a call about a booking already made ---------- */

const findReschedule = makeFinder([
  'reschedule', 're schedule', 'rescheduling', 'postpone', 'prepone', 'change the time', 'change time', 'change my time', 'change the timing', 'change timing',
  'change the date', 'change date', 'change the day', 'change the slot', 'change slot', 'change my slot', 'change the appointment', 'change my appointment',
  'change the booking', 'change my booking', 'another day', 'another date', 'another time', 'some other day', 'some other time', 'different day',
  'different date', 'different time', 'move the booking', 'move my booking', 'shift the booking', 'later date',
  'time badal', 'time badalna', 'time badlo', 'time change', 'date badal', 'date change', 'din badal', 'samay badal', 'doosre din', 'dusre din', 'kisi aur din', 'aage kar do',
  'bere dina', 'bere time', 'bere samaya', 'munde haaki', 'mundhe haaki',
  'time maathanum', 'time maathunga', 'time maatha', 'time maathi', 'time maatranum', 'neram maathanum', 'naal maathanum', 'date maathanum',
  'vera naal', 'vera time', 'vera neram', 'vera day', 'thalli vai', 'thalli vachu', 'thalli podunga',
  'time maarchandi', 'time marchandi', 'time maarchali', 'vere roju', 'vere time', 'vere samayam', 'vaayida', 'vayida',
  'रीशेड्यूल', 'पोस्टपोन', 'समय बदल', 'टाइम बदल', 'टाइम चेंज', 'तारीख बदल', 'दिन बदल', 'दूसरे दिन', 'किसी और दिन', 'आगे कर दो',
  'ರೀಶೆಡ್ಯೂಲ್', 'ಬೇರೆ ದಿನ', 'ಬೇರೆ ಸಮಯ', 'ಬೇರೆ ಟೈಮ್', 'ಸಮಯ ಬದಲ', 'ಟೈಮ್ ಬದಲ', 'ಟೈಮ್ ಚೇಂಜ್', 'ಮುಂದೂಡ',
  'ரீஷெட்யூல்', 'நேரம் மாத்த', 'டைம் மாத்த', 'நேரத்தை மாற்ற', 'தேதி மாத்த', 'வேற நாள்', 'வேறு நாள்', 'வேற டைம்', 'வேற நேரம்', 'தள்ளி வை',
  'రీషెడ్యూల్', 'వేరే రోజు', 'వేరే సమయం', 'వేరే టైమ్', 'సమయం మార్చ', 'టైమ్ మార్చ', 'వాయిదా',
], 'start');
const findCancelWord = makeFinder([
  'cancel', 'cancelled', 'canceled', 'cancellation', 'call off', 'radd', 'रद्द', 'कैंसिल', 'कैंसल', 'ಕ್ಯಾನ್ಸಲ್', 'ರದ್ದು', 'கேன்சல்', 'கேன்ஸல்', 'ரத்து', 'క్యాన్సిల్', 'క్యాన్సల్', 'రద్దు',
], 'start');
// "Don't want the booking", "don't come", "vara vendaam": a cancel without the word.
const findCancelPhrase = makeList([
  'booking vendaam', 'booking venda', 'booking beda', 'booking vaddu', 'booking nahi chahiye', "don't want the booking", 'dont want the booking', "don't need the booking",
  'no need to come', "don't come", 'dont come', 'do not come', "don't send", 'dont send', 'do not send',
  'mat bhejo', 'mat aao', 'mat aana', 'mat bhejna', 'vara vendaam', 'vara venda', 'varavendaam', 'anuppa vendaam', 'barbedi', 'baruvudu beda', 'kalisbedi', 'raavaddu', 'raa vaddu', 'raakandi', 'pampavaddu', 'pampakandi',
  'बुकिंग नहीं चाहिए', 'मत भेजो', 'मत आओ', 'मत आना', 'मत भेजिए', 'ಬುಕಿಂಗ್ ಬೇಡ', 'ಬರಬೇಡಿ', 'ಕಳಿಸಬೇಡಿ', 'ಕಳುಹಿಸಬೇಡಿ',
  'புக்கிங் வேண்டாம்', 'வர வேண்டாம்', 'வரவேண்டாம்', 'வர வேணாம்', 'அனுப்ப வேண்டாம்', 'బుకింగ్ వద్దు', 'రావద్దు', 'రాకండి', 'పంపవద్దు', 'పంపకండి',
]);
const findConfirm = makeList([
  'confirm', 'confirmed', 'keep it', 'keep the booking', 'keep my booking', "it's fine", 'its fine', "that's fine", 'thats fine', 'that works', 'works for me',
  'same time', 'as planned', 'as booked', 'all good', 'perfect', 'pakka', 'pukka', 'chalega', 'theek hai', 'thik hai',
  'ठीक है', 'चलेगा', 'पक्का', 'कन्फर्म', 'ಕನ್ಫರ್ಮ್', 'ಪಕ್ಕಾ', 'கன்ஃபர்ம்', 'கன்பார்ம்', 'பக்கா', 'కన్ఫర్మ్', 'పక్కా',
]);
// "Don't cancel", "cancel mat karo", "கேன்சல் பண்ணாதீங்க", "ಕ್ಯಾನ್ಸಲ್ ಮಾಡಬೇಡಿ".
const DONT_BEFORE = /(^|\s)(don t|dont|do not|no need to|not|never|t)\s+$/;
const DONT_AFTER = new Set(['vendaam', 'venda', 'vendam', 'beda', 'vaddu', 'mat', 'nahi', 'nahin', 'मत', 'नहीं', 'வேண்டாம்', 'வேணாம்', 'ಬೇಡ', 'వద్దు']);
const DONT_ENDINGS = /(theenga|dheenga|bedi|kandi|oddu|ாதீங்க|ாதே|ாதீர்கள்|ಬೇಡಿ|ಬೇಡ|కండి|ద్దు)$/;
const DONT_FILLERS = new Set(['panna', 'maadi', 'maadoke', 'cheyyadam', 'karna', 'kar', 'பண்ண', 'ಮಾಡ', 'చేయ', 'करना', 'कर']);
function saidDont(norm, hit) {
  if (DONT_BEFORE.test(norm.slice(0, hit.at))) return true;
  const { next, then } = around(norm, hit);
  const isDont = (w) => !!w && (DONT_AFTER.has(w) || DONT_ENDINGS.test(w));
  return isDont(next) || (DONT_FILLERS.has(next) && isDont(then));
}

/**
 * What a caller wants done with a booking they already have: 'reschedule',
 * 'cancel' or 'confirm', else null. A change of time wins over a cancel
 * ("cancel it and come another day"); "don't cancel" is a confirm. A plain
 * "no", "vendaam" or "nahi" is not a cancel on its own: it may be about
 * something else ("water wash vendaam"). A plain "yes" is a confirm, so use
 * this only when the call is about an existing booking.
 */
function detectBookingIntent(norm) {
  const text = String(norm || '');
  if (findReschedule(text).some((h) => !saidDont(text, h))) return 'reschedule';
  const cancels = findCancelWord(text);
  if (cancels.some((h) => !saidDont(text, h)) || findCancelPhrase(text)) return 'cancel';
  if (cancels.length) return 'confirm';
  const yesNo = detectYesNo(text, true);
  if (yesNo === 'no') return null;
  return findConfirm(text) || yesNo === 'yes' ? 'confirm' : null;
}

/* ---------- which wheel ---------- */

// Phrases with these words that are not about a wheel: "call me back", "right now".
const NOT_A_POSITION = /(^|\s)(call me back|call back|calling back|come back|go back|get back|back to|days back|weeks back|months back|years back|right now|right away|all right|alright|that s right|thats right|you re right|left it|left the car|left my|i left)(?=\s|$)/g;
const findWheelWord = makeList(['tyre', 'tyres', 'tire', 'tires', 'wheel', 'wheels', 'side', 'pahiya', 'pahiye', 'chakra', 'chakram', 'sakkaram', 'टायर', 'पहिया', 'पहिये', 'साइड', 'ಟೈರ್', 'ಚಕ್ರ', 'ಸೈಡ್', 'டயர்', 'சக்கர', 'சைடு', 'டயரு', 'టైర్', 'టైరు', 'చక్రం', 'సైడ్']);
const AXLES = [
  ['front', makeFinder([
    'front', 'agla', 'agli', 'agle', 'aage wala', 'aage wali', 'aage wale', 'aage ka', 'aage ki', 'aage ke', 'munnadi', 'munnaadi', 'mun pakkam', 'munbakkam', 'munde', 'mundhe', 'mundina', 'mundu', 'mundhu', 'mundu vaipu',
    'आगे वाला', 'आगे वाली', 'आगे वाले', 'आगे का', 'आगे की', 'आगे के', 'अगला', 'अगली', 'अगले', 'ಮುಂದಿನ', 'ಮುಂದೆ', 'ಮುಂಭಾಗ', 'ಮುಂಬದಿ',
    'முன்னாடி', 'முன்பக்க', 'முன் பக்க', 'முன் டயர்', 'முன் சக்கர', 'ముందు', 'ముందర',
  ], 'start')],
  ['rear', makeFinder([
    'rear', 'back', 'backside', 'pichla', 'pichli', 'pichle', 'peeche wala', 'peeche wali', 'peeche ka', 'peeche ki', 'peeche ke', 'piche wala', 'pinnadi', 'pinnaadi', 'pin pakkam', 'pinbakkam', 'hinde', 'hindina', 'hinbadi', 'venaka', 'venuka', 'venaka vaipu',
    'पीछे वाला', 'पीछे वाली', 'पीछे वाले', 'पीछे का', 'पीछे की', 'पीछे के', 'पिछला', 'पिछली', 'पिछले', 'ಹಿಂದಿನ', 'ಹಿಂದೆ', 'ಹಿಂಭಾಗ', 'ಹಿಂಬದಿ',
    'பின்னாடி', 'பின்பக்க', 'பின் பக்க', 'பின் டயர்', 'பின் சக்கர', 'వెనుక', 'వెనక',
  ], 'start')],
];
const SIDES = [
  ['left', makeFinder([
    'left', 'baayan', 'bayan', 'baaya', 'baayi', 'baayein', 'bayen', 'edathu', 'idathu', 'edadhu', 'idadhu', 'edagade', 'yedagade', 'edada', 'edama', 'yedama',
    'बायां', 'बाएं', 'बाईं', 'बायें', 'बाया', 'लेफ्ट', 'ಎಡಗಡೆ', 'ಎಡಭಾಗ', 'ಎಡಬದಿ', 'ಎಡದ', 'ಲೆಫ್ಟ್', 'இடது', 'இடப்பக்க', 'இட பக்க', 'லெஃப்ட்', 'லெப்ட்', 'ఎడమ', 'లెఫ్ట్',
  ], 'start'), makeFinder(['ಎಡ'], 'word')],
  ['right', makeFinder([
    'right', 'daayan', 'dayan', 'daaya', 'daayi', 'daayein', 'dayen', 'valathu', 'valadhu', 'balagade', 'balada', 'kudi', 'kudi vaipu',
    'दायां', 'दाएं', 'दाईं', 'दायें', 'दाया', 'राइट', 'ಬಲಗಡೆ', 'ಬಲಭಾಗ', 'ಬಲಬದಿ', 'ಬಲದ', 'ರೈಟ್', 'வலது', 'வலப்பக்க', 'வல பக்க', 'ரைட்', 'కుడి', 'రైట్',
  ], 'start'), makeFinder(['ಬಲ'], 'word')],
];

/**
 * Which wheel the caller means: { axle: 'front'|'rear'|null, side: 'left'|'right'|null,
 * position: 'front_left', 'rear', 'left'... (the two joined) }, or null when
 * neither is said. Only in a short answer ("front left") or a sentence about
 * a wheel, tyre or side, because "front", "back" and the Indian words for
 * them also mean "before" and "ago". Both said ("front and back") leaves
 * that part null.
 */
function detectWheelPosition(norm) {
  const text = String(norm || '').replace(NOT_A_POSITION, ' ');
  if (text.trim().split(' ').length > 5 && !findWheelWord(text)) return null;
  const one = (list) => {
    const said = list.filter(([, ...finders]) => finders.some((find) => find(text).length)).map(([name]) => name);
    return said.length === 1 ? said[0] : null;
  };
  const axle = one(AXLES);
  const side = one(SIDES);
  return axle || side ? { axle, side, position: [axle, side].filter(Boolean).join('_') } : null;
}

/* ---------- edge cases from the owner's plan (December 2026) ---------- */

// On the highway and stopped there: stranded, in any language.
const HIGHWAY = /(^|\s)(highway|हाईवे|ಹೈವೇ|ஹைவே|హైవే)/;
const STOPPED_THERE = /(^|\s)(stopped|stuck|stalled|died|dead|band|ruk|nikkudhu|ninnuduchu|nintuduchu|nintide|ninthide|nilichipoyindi|aagipoyindi|agipoyindi|बंद|रुक|ಬಂದ್|ನಿಂತ|நின்னு|நின்று|ஆஃப்|ఆగిపోయ|నిలిచిపోయ)/;

// Row 1: a person, child or animal said together with danger makes it urgent.
const findPeople = makeList([
  'child', 'children', 'kid', 'kids', 'baby', 'babies', 'my son', 'my daughter', 'toddler', 'infant', 'old man', 'old woman', 'elderly', 'grandmother',
  'grandfather', 'pregnant', 'passenger', 'passengers', 'someone inside', 'somebody inside', 'person inside', 'people inside', 'family inside',
  'dog', 'puppy', 'cat', 'pet', 'animal',
  'bachcha', 'bacha', 'baccha', 'bachche', 'bacche', 'bachchi', 'kutta', 'kutte', 'billi', 'buzurg',
  'magu', 'makkalu', 'naayi', 'nayi', 'kuzhandhai', 'kuzhanthai', 'kozhandha', 'kozhanthai', 'pasanga', 'naai', 'naaye', 'pillalu', 'pilladu', 'bidda', 'kukka',
  'बच्चा', 'बच्चे', 'बच्ची', 'बच्चों', 'कुत्ता', 'बिल्ली', 'बुज़ुर्ग', 'बुजुर्ग', 'गर्भवती',
  'ಮಗು', 'ಮಕ್ಕಳು', 'ನಾಯಿ', 'ಬೆಕ್ಕು', 'ಹಿರಿಯ', 'குழந்தை', 'குழந்தைங்க', 'பிள்ளை', 'பசங்க', 'நாய்', 'பூனை', 'வயசானவங்க',
  'పిల్ల', 'పిల్లలు', 'బిడ్డ', 'కుక్క', 'పిల్లి', 'పెద్దవాళ్ళు',
]);
// Locked or shut in: a danger only with a person or animal ("my keys are locked inside" is a lock job).
const findShutIn = makeList([
  'locked inside', 'locked in', 'stuck inside', 'shut inside', 'andar band', 'andar fas', 'ulla maatikitt', 'ulla maattikitt', 'olage sikkond', 'lopala irukkupoy',
  'अंदर बंद', 'अंदर फंस', 'ಒಳಗೆ ಸಿಕ್ಕ', 'உள்ள மாட்டிக்', 'உள்ளே மாட்டிக்', 'లోపల ఇరుక్కు',
]);

// Row 2: the caller is driving right now. First person and present only: "it shakes
// while driving" describes the fault, not the caller.
const findDriving = makeList([
  'i am driving', 'i m driving', 'im driving', 'i am currently driving', 'driving right now', 'driving now', 'while i am driving', 'i am on the road',
  'i m on the road', 'im on the road', 'on the road right now', 'i am on the highway', 'i m on the highway', 'im on the highway', 'on the highway right now',
  'on the highway now', 'i am on the way', 'behind the wheel',
  'chala raha hoon', 'chala raha hu', 'chala rahi hoon', 'chala rahi hu', 'chala raha hun', 'abhi chala raha', 'main chala raha', 'gaadi chala raha', 'gadi chala raha',
  'drive kar raha', 'drive kar rahi', 'chalate hue baat', 'highway pe hoon', 'highway par hoon', 'highway pe hu', 'road pe hoon',
  'ottitu irukken', 'ottittu irukken', 'ottikittu irukken', 'otitu iruken', 'drive pannitu irukken', 'drive panniktu irukken', 'highway la irukken', 'road la irukken',
  'drive madta idini', 'drive maadta iddini', 'drive madtidini', 'odistidini', 'odista idini', 'highway alli iddini',
  'drive chestunna', 'drive chesthunna', 'drive chestunnanu', 'naduputunna', 'naduputhunna', 'highway lo unna', 'road meeda unna',
  'चला रहा हूं', 'चला रहा हूँ', 'चला रही हूं', 'चला रही हूँ', 'ड्राइव कर रहा', 'ड्राइव कर रही', 'हाईवे पे हूं', 'हाईवे पर हूं', 'हाईवे पर हूँ',
  'ಡ್ರೈವ್ ಮಾಡ್ತಿದ್ದೀನಿ', 'ಡ್ರೈವ್ ಮಾಡುತ್ತಿದ್ದೇನೆ', 'ಓಡಿಸ್ತಿದ್ದೀನಿ', 'ಓಡಿಸುತ್ತಿದ್ದೇನೆ', 'ಹೈವೇಲಿ ಇದ್ದೀನಿ', 'ಹೈವೇನಲ್ಲಿ ಇದ್ದೇನೆ',
  'ஓட்டிட்டு இருக்கேன்', 'ஓட்டிக்கிட்டு இருக்கேன்', 'டிரைவ் பண்ணிட்டு', 'ட்ரைவ் பண்ணிட்டு', 'ஹைவேல இருக்கேன்', 'ஹைவேயில் இருக்கேன்',
  'డ్రైవ్ చేస్తున్నా', 'డ్రైవ్ చేస్తున్నాను', 'నడుపుతున్నా', 'నడుపుతున్నాను', 'హైవే మీద ఉన్నా', 'హైవేలో ఉన్నా',
]);

/** "I'm on the highway", "gaadi chala raha hoon": the caller is driving now. */
function detectDriving(norm) {
  const text = String(norm || '');
  if (findDriving(text)) return true;
  // "On the highway" with nothing about being stopped: driving.
  return HIGHWAY.test(text) && !STOPPED_THERE.test(text) && /(^|\s)(on|in|pe|par|la|alli|lo|में|पर|पे)\s+(the\s+)?(highway|हाईवे|ಹೈವೇ|ஹைவே|హైవే)|(highway|हाईवे|ಹೈವೇ|ஹைவே|హైవే)\S*\s+(pe|par|la|le|alli|lo|mein|me|irukken|iddini|unna|hoon|hu)(\s|$)/.test(text);
}

// "Okay", "pulled over", "done", "stopped the car": the caller is safe to talk.
const findPulledOver = makeList([
  'pulled over', 'pulled up', 'parked', 'stopped the car', 'i stopped', 'i have stopped', 'stopped now', 'stopped', 'side me', 'side mein', 'side la', 'side alli', 'side lo',
  'ok', 'okay', 'yes', 'yeah', 'done', 'safe', 'ready', 'go ahead', 'tell me', 'haan', 'ruk gaya', 'ruk gayi', 'rok diya', 'rok di', 'nirthiddini', 'nilsiddini', 'niruthiten', 'niruthitten',
  'aapitini', 'aapesanu', 'aapesa', 'sari', 'seri', 'sare', 'theek hai', 'howdu', 'aama',
  'रोक दी', 'रोक दिया', 'रुक गया', 'रुक गई', 'साइड में', 'ठीक है', 'हां', 'ಸರಿ', 'ನಿಲ್ಲಿಸಿದ್ದೀನಿ', 'ನಿಲ್ಲಿಸಿದೆ', 'ಸೈಡ್ ಹಾಕಿದ್ದೀನಿ', 'ಹೌದು',
  'சரி', 'நிறுத்திட்டேன்', 'நிறுத்திட்டேன்', 'ஓரமா நிறுத்திட்டேன்', 'ஆமா', 'సరే', 'ఆపేశాను', 'ఆపాను', 'పక్కకు ఆపాను', 'అవును',
]);

// Row 3: someone else's car ("my dad's car", "my friend's").
const findOtherOwner = makeList([
  "my dad's", 'my dads', "my father's", 'my fathers', "my mom's", 'my moms', "my mum's", "my mother's", 'my mothers', "my friend's", 'my friends car',
  "friend's car", 'friends car', "my brother's", 'my brothers car', "my sister's", 'my sisters car', "my wife's", 'my wifes car', "my husband's", 'my husbands car',
  "my son's", 'my sons car', "my daughter's", 'my daughters car', "my uncle's", "my boss's", "my neighbour's", "my neighbor's", "my colleague's", "my cousin's",
  "someone else's", 'not my car', 'for my friend', 'for my father', 'for my dad', 'for my mother', 'for my brother', 'for a friend', 'on behalf of',
  'papa ki gaadi', 'papa ki gadi', 'papa ki car', 'pitaji ki', 'mummy ki gaadi', 'mummy ki car', 'dost ki gaadi', 'dost ki car', 'bhai ki gaadi', 'bhai ki car', 'bhaiya ki',
  'appana car', 'appana kaaru', 'nanna appana', 'friend du car', 'friend dhu car', 'snehitana car', 'annana car', 'amma car', 'thammana car',
  'appa car', 'appavoda car', 'appa oda car', 'appavudaya', 'friend oda car', 'friendoda car', 'nanbanoda', 'nanban car', 'annanoda car', 'ammavoda car', 'thambi car',
  'naanna car', 'maa naanna', 'friend di car', 'friend car', 'snehithudi car', 'annayya car', 'amma di car', 'tammudi car',
  'पापा की गाड़ी', 'पापा की गाडी', 'पापा की कार', 'पिताजी की', 'दोस्त की गाड़ी', 'दोस्त की गाडी', 'दोस्त की कार', 'भाई की गाड़ी', 'भाई की गाडी', 'भाई की कार', 'मम्मी की',
  'ಅಪ್ಪನ ಕಾರು', 'ಅಪ್ಪನ ಕಾರ್', 'ಸ್ನೇಹಿತನ ಕಾರು', 'ಫ್ರೆಂಡ್ ಕಾರು', 'ಫ್ರೆಂಡ್‌ದು', 'ಅಣ್ಣನ ಕಾರು', 'ಅಮ್ಮನ ಕಾರು',
  'அப்பாவோட கார்', 'அப்பா கார்', 'நண்பனோட கார்', 'நண்பன் கார்', 'ஃப்ரெண்ட் கார்', 'ஃப்ரெண்டோட கார்', 'அண்ணனோட கார்', 'அம்மாவோட கார்',
  'నాన్న కారు', 'మా నాన్న', 'స్నేహితుడి కారు', 'ఫ్రెండ్ కారు', 'అన్నయ్య కారు', 'అమ్మ కారు',
]);

/**
 * A name and an Indian mobile number in one answer ("Ravi, 98450 12345",
 * "my father Suresh nine eight four five..."): { name, phone } with either null.
 */
const DIGIT_WORDS = { zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };
const CONTACT_FILLERS = new Set([
  'his', 'her', 'their', 'name', 'is', 'number', 'phone', 'mobile', 'and', 'the', 'call', 'my', 'father', 'dad', 'mother', 'mom', 'friend', 'brother', 'sister',
  'wife', 'husband', 'son', 'daughter', 'uncle', 'it', 's', 'its', 'please', 'on', 'at', 'to', 'mr', 'mrs', 'ms', 'sir', 'naam', 'hai', 'aur', 'ka', 'ki', 'number',
  'per', 'pe', 'papa', 'dost', 'bhai', 'appa', 'amma', 'naanna', 'peru', 'per', 'hesaru', 'avaru', 'avar', 'avanga', 'vaalla', 'ok', 'okay', 'yes', 'double', 'triple',
]);
function detectContact(text) {
  let raw = asciiDigits(String(text || '')).toLowerCase();
  // "double five" -> "5 5"
  raw = raw.replace(/\b(double|triple)\s+(\d|zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/g, (_, n, d) => {
    const digit = DIGIT_WORDS[d] || d;
    return Array(n === 'double' ? 2 : 3).fill(digit).join(' ');
  });
  const spoken = raw.replace(/\b(zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/g, (w) => DIGIT_WORDS[w]);
  const digits = spoken.replace(/\D/g, '');
  const m = /(?:91|0)?([6-9]\d{9})$/.exec(digits) || /([6-9]\d{9})/.exec(digits);
  const phone = m ? m[1] : null;
  const words = normalize(spoken.replace(/[0-9+]/g, ' '))
    .split(' ')
    .filter((w) => w && !CONTACT_FILLERS.has(w) && !/^\d+$/.test(w));
  const nameWords = words.slice(0, 3);
  const original = new Map(String(text).split(/[^\p{L}]+/u).filter(Boolean).map((w) => [w.toLowerCase(), w]));
  const name = nameWords.length && nameWords.length <= 3
    ? nameWords.map((w) => original.get(w) || (isAscii(w) ? w.replace(/^[a-z]/, (c) => c.toUpperCase()) : w)).join(' ')
    : null;
  return { name, phone };
}

// Row 7: a brand with no model ("my Hyundai"). The makes we know, with spoken forms.
const BRAND_WORDS_RAW = [
  ['Hyundai', ['hyundai', 'hundai', 'huyndai', 'hyundia', 'ह्युंडई', 'हुंडई', 'ह्यूंडई', 'ಹುಂಡೈ', 'ಹ್ಯುಂಡೈ', 'ஹூண்டாய்', 'ஹுண்டாய்', 'హ్యుందాయ్', 'హుండై']],
  ['Maruti Suzuki', ['maruti', 'maruthi', 'suzuki', 'maruti suzuki', 'मारुति', 'मारुती', 'सुजुकी', 'ಮಾರುತಿ', 'ಸುಜುಕಿ', 'மாருதி', 'சுசுகி', 'మారుతి', 'సుజుకి']],
  ['Tata', ['tata', 'टाटा', 'ಟಾಟಾ', 'டாடா', 'టాటా']],
  ['Mahindra', ['mahindra', 'mahendra', 'महिंद्रा', 'ಮಹೀಂದ್ರಾ', 'ಮಹಿಂದ್ರಾ', 'மஹிந்திரா', 'மகிந்திரா', 'మహీంద్రా']],
  ['Honda', ['honda', 'होंडा', 'ಹೋಂಡಾ', 'ஹோண்டா', 'హోండా']],
  ['Toyota', ['toyota', 'टोयोटा', 'ಟೊಯೋಟಾ', 'டொயோட்டா', 'டயோட்டா', 'టయోటా', 'టొయోటా']],
  ['Kia', ['kia', 'किआ', 'किया', 'ಕಿಯಾ', 'கியா', 'కియా']],
  ['Renault', ['renault', 'renalt', 'reno', 'रेनॉल्ट', 'ರೆನಾಲ್ಟ್', 'ரெனோ', 'రెనాల్ట్']],
  ['Nissan', ['nissan', 'निसान', 'ನಿಸ್ಸಾನ್', 'நிசான்', 'నిస్సాన్']],
  ['Volkswagen', ['volkswagen', 'vw', 'volks wagen', 'फॉक्सवैगन', 'ಫೋಕ್ಸ್‌ವ್ಯಾಗನ್', 'ஃபோக்ஸ்வேகன்', 'వోక్స్‌వ్యాగన్']],
  ['Skoda', ['skoda', 'स्कोडा', 'ಸ್ಕೋಡಾ', 'ஸ்கோடா', 'స్కోడా']],
  ['Ford', ['ford', 'फोर्ड', 'ಫೋರ್ಡ್', 'ஃபோர்டு', 'ఫోర్డ్']],
  ['MG', ['mg', 'm g', 'morris garages', 'एमजी', 'ಎಂಜಿ', 'எம்ஜி', 'ఎంజీ']],
];
const BRAND_WORDS = BRAND_WORDS_RAW.map(([make, words]) => ({ make, find: makeList(words) }));

const BRAND_SCRIPTS = { hi: /[\u0900-\u097F]/, kn: /[\u0C80-\u0CFF]/, ta: /[\u0B80-\u0BFF]/, te: /[\u0C00-\u0C7F]/ };
const BRAND_LISTS = new Map(BRAND_WORDS_RAW.map(([make, words]) => [make, words]));
/** The make as said in the caller's script ("ஹூண்டாய்"), else its English name. */
function brandSpoken(make, lang) {
  const script = BRAND_SCRIPTS[lang];
  return (script && (BRAND_LISTS.get(make) || []).find((w) => script.test(w))) || make;
}
/** Only a brand and small words ("my Hyundai", "Tata car"): the make, else null. */
const BRAND_FILLERS = new Set(['my', 'a', 'an', 'the', 'car', 'its', 'it', 's', 'is', 'gaadi', 'gadi', 'vandi', 'kaaru', 'kaar', 'one', 'company', 'मेरी', 'गाड़ी', 'गाडी', 'कार', 'ಕಾರು', 'ನನ್ನ', 'கார்', 'என்', 'என்னோட', 'కారు', 'నా']);
function brandOnly(text) {
  const norm = normalize(text);
  const make = detectBrand(norm);
  if (!make) return null;
  const words = (BRAND_LISTS.get(make) || []).map(normalize);
  let rest = ` ${norm} `;
  for (const w of words.sort((a, b) => b.length - a.length)) rest = rest.split(` ${w} `).join(' ');
  return rest.trim().split(' ').filter((w) => w && !BRAND_FILLERS.has(w)).length ? null : make;
}

/** The make, when a brand is said and no model of ours is ("my Hyundai", "it's a Tata"). */
function detectBrand(norm) {
  const text = String(norm || '');
  const hit = BRAND_WORDS.find((b) => b.find(text));
  return hit ? hit.make : null;
}

// The models people name most, for "For example i20, Creta or Venue".
const BRAND_EXAMPLES = {
  Hyundai: ['Hyundai i20', 'Hyundai Creta', 'Hyundai Venue'], 'Maruti Suzuki': ['Maruti Swift', 'Maruti Baleno', 'Maruti Brezza'],
  Tata: ['Tata Nexon', 'Tata Tiago', 'Tata Punch'], Mahindra: ['Mahindra Scorpio', 'Mahindra XUV700', 'Mahindra Thar'],
  Honda: ['Honda City', 'Honda Amaze', 'Honda Elevate'], Toyota: ['Toyota Innova', 'Toyota Fortuner', 'Toyota Glanza'], Kia: ['Kia Seltos', 'Kia Sonet', 'Kia Carens'],
};
/** Up to three known models of a make, as catalogue entries (spoken in the caller's script by call.js). */
function brandExamples(make, n = 3) {
  const named = (BRAND_EXAMPLES[make] || []).map((name) => CARS.find((c) => c.name === name)).filter(Boolean);
  const rest = CARS.filter((c) => c.make === make && !named.includes(c));
  return [...named, ...rest].slice(0, n).map((c) => ({ name: c.name, segment: c.segment, known: true }));
}

// Row 7: models in the parts table that we have no price table for ("Hyundai Elantra",
// "Maruti Zen"): their size is known, so a rough price can be given by size.
const { cars: PART_CARS } = require('./data/parts.json');
const KNOWN_IDS = new Set(CARS.map((c) => c.id));
const unlistedMatchers = PART_CARS.filter((c) => !KNOWN_IDS.has(c.id)).map((c) => ({
  car: { name: c.name, segment: c.segment, make: c.make },
  find: makeList([c.name, ...(c.aliases || []).filter((a) => !/^\d+$/.test(a) && normalize(a).length >= 3)]),
}));
/** A model we have no prices for, by name ("my Elantra"): { name, segment, make }, or null. */
function detectUnlistedCar(norm) {
  const text = String(norm || '');
  // The longest name said wins ("Grand i10 Nios" over "Grand i10").
  let best = null;
  for (const m of unlistedMatchers) {
    const hit = m.find(text);
    if (hit && (!best || normalize(hit).length > best.len)) best = { car: m.car, len: normalize(hit).length };
  }
  return best ? { ...best.car } : null;
}

// Row 8: the car's year, said oddly. "2019 model, bought in 2021" is a 2019 model;
// "5 years old" is this year minus 5; "BS6" is 2020 or later.
const BOUGHT_BEFORE = /(^|\s)(bought|purchased|got it|took it|liya|kharida|kharidi|vangina|vaanginen|vaangunadhu|tagonde|thagondidini|konnanu|konna|खरीदा|ली थी|ವಾಂಗಿದ|ತಗೊಂಡ|வாங்கின|కొన్న)(\s+\S+){0,2}\s*$/;
const AGE_SAID = /(^|\s)(\d{1,2})\s+(years?|yrs?|saal|sal|varsha|varusham|varsham|samvatsaralu|साल|वर्ष|ವರ್ಷ|வருஷம்|வருடம்|సంవత్సరాలు|ఏళ్ళు)\s*(old|purani|purana|purani hai|aachu|achu|aagide|haleya|ayyindi|पुरानी|पुराना|ಹಳೆಯ|ஆச்சு|అయ్యింది)/;
const BS6 = /(^|\s)(bs\s?6|bs\s?vi|bharat stage 6|bharat stage vi|बीएस ?6|ಬಿಎಸ್ ?6|பிஎஸ் ?6|బీఎస్ ?6)(\s|$)/;
/**
 * The car's model year from one answer: { year, how: 'model' | 'bought' | 'age' | 'bs6' }
 * or null. A year said with "model" (or a bare one) beats a year bought.
 */
function detectCarYear(norm, now = new Date()) {
  const text = asciiDigits(String(norm || ''));
  const thisYear = new Date(now.getTime() + 5.5 * 3600 * 1000).getUTCFullYear();
  // Take out the year bought, then look again.
  const words = text.split(' ');
  const bought = [];
  const kept = words.map((w, i) => {
    if (/^\d{4}$/.test(w) && BOUGHT_BEFORE.test(` ${words.slice(0, i).join(' ')}`)) {
      bought.push(Number(w));
      return 'x';
    }
    return w;
  });
  const model = detectYear(kept.join(' '), now);
  if (model) return { year: model, how: 'model' };
  const age = AGE_SAID.exec(text);
  if (age && Number(age[2]) <= 40) return { year: thisYear - Number(age[2]), how: 'age' };
  if (BS6.test(text)) return { year: 2020, how: 'bs6' };
  const latest = latestModelYear(now);
  const b = bought.find((y) => y >= 1980 && y <= latest);
  return b ? { year: b, how: 'bought' } : null;
}
// "Which year did you note?", "what year did you put?": read it back.
const findYearAsk = makeList([
  'which year', 'what year', 'year did you', 'year you noted', 'year you have', 'confirm the year', 'kaunsa saal', 'kaun sa saal', 'kitne saal ka likha', 'yaava varsha',
  'endha varusham', 'entha varusham', 'ye year', 'konsa year', 'कौन सा साल', 'कौनसा साल', 'ಯಾವ ವರ್ಷ', 'எந்த வருஷம்', 'எந்த வருடம்', 'ఏ సంవత్సరం',
]);

// Row 10: two symptoms that are usually one fault. Each pair: two lists of words; both said
// means one job, said once with "these are usually the same problem".
const SAME_FAULT = [
  {
    code: 'BAT-REPL',
    a: ['dim', 'dim lights', 'lights are dim', 'lights dim', 'weak lights', 'lights weak', 'light kam', 'roshni kam', 'light dim', 'mand', 'मंद', 'धीमी लाइट', 'ಲೈಟ್ ಡಿಮ್', 'ಮಂದ', 'வெளிச்சம் கம்மி', 'லைட் டிம்', 'లైట్ డిమ్', 'వెలుతురు తక్కువ'],
    b: ['not starting', "won't start", 'wont start', 'does not start', "doesn't start", 'start nahi', 'start aagala', 'start agtilla', 'start aagtilla', 'start avvatledu', 'स्टार्ट नहीं', 'ಸ್ಟಾರ್ಟ್ ಆಗ', 'ஸ்டார்ட் ஆக', 'స్టార్ట్ అవ్వ', 'slow crank', 'cranking slow', 'clicking'],
  },
  {
    code: 'COOL-DIAG',
    a: ['sweet smell', 'sweet smelling', 'smells sweet', 'syrup smell', 'meethi smell', 'meethi badbu', 'meetha smell', 'inippu vasanai', 'sihi vasane', 'teeyani vasana', 'मीठी बदबू', 'मीठी गंध', 'मीठी स्मेल', 'ಸಿಹಿ ವಾಸನೆ', 'இனிப்பு வாசனை', 'తీయని వాసన'],
    b: ['overheat', 'overheating', 'over heating', 'heating up', 'temperature', 'garam', 'garam ho', 'heat aagudhu', 'heat aaguthu', 'heat agtide', 'heat avtundi', 'ओवरहीट', 'गरम', 'गर्म', 'ಓವರ್‌ಹೀಟ್', 'ಬಿಸಿ', 'ஓவர்ஹீட்', 'சூடா', 'ஓவர் ஹீட்', 'ఓవర్‌హీట్', 'వేడి'],
  },
  {
    code: 'COOL-DIAG',
    a: ['overheat', 'overheating', 'over heating', 'temperature high', 'temperature goes up', 'ओवरहीट', 'ಓವರ್‌ಹೀಟ್', 'ஓவர்ஹீட்', 'ఓవర్‌హీట్'],
    b: ['ac stops cooling', 'ac stops', 'ac goes warm', 'ac warm', 'ac not cooling', 'ac cooling nahi', 'ac cooling aagala', 'ac thanda nahi', 'एसी ठंडा नहीं', 'ಎಸಿ ಕೂಲಿಂಗ್ ಇಲ್ಲ', 'ஏசி கூலிங் ஆகல', 'ఏసీ కూలింగ్ లేదు'],
  },
  {
    code: 'BRK-SVC',
    a: ['brake', 'brakes', 'braking', 'ब्रेक', 'ಬ್ರೇಕ್', 'பிரேக்', 'బ్రేక్'],
    b: ['steering shakes when', 'steering vibrates when', 'steering wheel shakes when', 'vibration when braking', 'shakes when braking', 'vibrates when braking', 'shakes when i brake', 'vibrates when i brake', 'brake dabane par steering', 'brake pidikkum podhu steering', 'brake hakidaga steering', 'brake vesinappudu steering'],
  },
  {
    code: 'AC-SVC',
    a: ['ac smell', 'smell from ac', 'smell from the ac', 'ac smells', 'ac se badbu', 'एसी से बदबू', 'ಎಸಿ ವಾಸನೆ', 'ஏசி வாசனை', 'ஏசி நாத்தம்', 'ఏసీ వాసన'],
    b: ['not cooling', 'no cooling', 'cooling nahi', 'thanda nahi', 'cooling aagala', 'cooling illa', 'cooling ledu', 'ठंडा नहीं', 'कूलिंग नहीं', 'ಕೂಲಿಂಗ್ ಇಲ್ಲ', 'கூலிங் ஆகல', 'கூலிங் இல்ல', 'కూలింగ్ లేదు', 'weak air', 'less air'],
  },
  {
    code: 'SUSP-DIAG',
    a: ['pulls to one side', 'pulling to one side', 'pulls to the left', 'pulls to the right', 'pulling left', 'pulling right', 'ek taraf kheench', 'oru pakkam izhukku', 'ondu kade elitha', 'oka vaipu laagu'],
    b: ['uneven tyre', 'tyre wear', 'tyres wearing', 'tyre worn on one side', 'tyre ghis', 'tyre theyuthu', 'tyre savede', 'tyre arigi'],
  },
].map((p) => ({ code: p.code, a: makeList(p.a), b: makeList(p.b) }));

/** Two symptoms that are usually one fault, both said: that job's code, else null. */
function detectSameFault(norm) {
  const text = String(norm || '');
  const hit = SAME_FAULT.find((p) => p.a(text) && p.b(text));
  return hit ? hit.code : null;
}

// Row 9: an unknown problem that still sounds like a fault with the car.
const findProblemSign = makeList([
  'not working', 'stopped working', 'doesn t work', 'doesnt work', 'does not work', 'broken', 'broke', 'damaged', 'damage', 'leak', 'leaking', 'leaks', 'noise', 'sound',
  'smell', 'smells', 'faulty', 'stuck', 'loose', 'cracked', 'crack', 'torn', 'jammed', 'not opening', 'not closing', 'falling off', 'hanging',
  'kaam nahi', 'kharab', 'toot', 'tut gaya', 'awaaz', 'velai seyyala', 'work aagala', 'odanjiruchu', 'kelsa maadtilla', 'haalaagide', 'pani cheyyatledu', 'paadaindi',
  'काम नहीं', 'खराब', 'टूट', 'ಕೆಲಸ ಮಾಡ್ತಿಲ್ಲ', 'ಹಾಳಾಗಿದೆ', 'வேலை செய்யல', 'உடைஞ்சு', 'పని చేయట్లేదు', 'పాడైంది',
]);
/** A real fault with the car said in words we have no job for ("the glovebox is broken"). */
const soundsLikeProblem = (norm) => !!findProblemSign(String(norm || ''));

// Row 19: a turn that is only noise or fillers ("hmm", "uh", "[noise]", "...").
const FILLER_ONLY = /^(?:\s|hmm+|hm+|um+|uh+|ah+|aa+h*|eh+|er+|mm+|oh+|ha+|huh|haan haan|noise|music|background|inaudible|unintelligible|unk|अं+|हम्म+|ಹ್ಮ್|ம்ம்|హ్మ్)*$/;
/** Nothing that could be an answer: under two letters, or only fillers and noise tags. */
function isNoise(text) {
  const raw = String(text || '').replace(/[[\]<>()*.,!?…\-_~"'`]/g, ' ').trim();
  const letters = raw.replace(/[\s\d]/g, '');
  if (!raw) return false; // silence is its own turn
  if (/\d/.test(raw)) return false; // "2", "560034"
  if (letters.length < 2) return true;
  return FILLER_ONLY.test(normalize(raw));
}

// Row 12: "the later one", "the last one", "the earlier one" among the times offered.
const findLaterOne = makeList(['later one', 'the later', 'last one', 'the last', 'late one', 'baad wala', 'baad wali', 'aakhri', 'last wala', 'kadaisi', 'last onnu', 'kadeya', 'chivari', 'आखिरी', 'बाद वाला', 'बाद वाली', 'ಕೊನೆಯ', 'கடைசி', 'చివరి']);
const findEarlierOne = makeList(['earlier one', 'the earlier', 'early one', 'earliest', 'first one', 'pehle wala', 'pehle wali', 'pehla wala', 'modhal', 'mudhal', 'modalu', 'modati', 'पहले वाला', 'पहले वाली', 'ಮೊದಲನೆ', 'ಮೊದಲ', 'முதல்', 'మొదటి']);
/** Which of the offered times: 0, 1, 2, 'last', or null. */
function detectPick(norm) {
  const text = String(norm || '');
  if (findLaterOne(text)) return 'last';
  const choice = detectChoice(text);
  if (choice && /^option_\d$/.test(choice)) return Number(choice.slice(-1)) - 1;
  if (findEarlierOne(text)) return 0;
  return null;
}

// Row 12: Bengaluru pincodes, said as six digits ("560034") or one digit at a time.
const PINCODES = Object.fromEntries(Object.entries(catalogue.pincodes || {}).filter(([k]) => /^\d{6}$/.test(k)));
const AREA_BY_NAME = new Map(catalogue.areas.map((a) => [a.name.toLowerCase(), a]));
/** The area a Bengaluru pincode stands for: { name, zone, city, known, pincode }, or null. */
function detectPincode(norm) {
  const digits = asciiDigits(String(norm || '')).replace(/(\d)\s+(?=\d)/g, '$1');
  const m = /(^|\D)(56[0-2]\d{3})(\D|$)/.exec(digits);
  if (!m) return null;
  const pin = m[2];
  const row = PINCODES[pin];
  if (!row) return pin.startsWith('560') ? { name: `Bengaluru ${pin}`, zone: null, city: 'bengaluru', known: false, pincode: pin } : null;
  const area = AREA_BY_NAME.get(row.name.toLowerCase());
  return { name: area ? area.name : row.name, zone: area ? area.zone : row.zone, city: 'bengaluru', known: true, pincode: pin };
}

// Rows 5 and 6: which language a line is in, with romanised words for each.
const ROMAN_MARKERS = {
  hi: ['hai', 'hain', 'nahi', 'nahin', 'kya', 'mera', 'meri', 'mere', 'gaadi', 'gadi', 'raha', 'rahi', 'rahe', 'hoon', 'kar', 'karo', 'karna', 'aur', 'bhi', 'kuch', 'bahut', 'abhi', 'aaj', 'kal', 'theek', 'accha', 'acha', 'haan', 'ji', 'mein', 'ko', 'se', 'ka', 'ki', 'ke', 'hota', 'hoti', 'chal', 'chalti', 'awaaz', 'aawaz', 'thanda', 'kitna', 'kaise', 'kab', 'kahan', 'woh', 'yeh', 'lekin', 'par', 'wala', 'wali', 'dikkat', 'samasya', 'bolo', 'batao', 'chahiye', 'jaldi'],
  ta: ['illai', 'irukku', 'iruku', 'irukken', 'aagala', 'agala', 'enna', 'ennoda', 'vandi', 'pannunga', 'panna', 'romba', 'konjam', 'aama', 'venum', 'vendaam', 'vendam', 'theriyala', 'theriyadhu', 'varudhu', 'varuthu', 'varala', 'enakku', 'naan', 'onnum', 'sollunga', 'eppo', 'inniki', 'naalaiku', 'aachu', 'podhu', 'pidikkum', 'odala', 'satham', 'sattham', 'kitta', 'oda', 'thaan', 'dhaan'],
  kn: ['ide', 'idhe', 'aagtilla', 'agtilla', 'aagthilla', 'maadi', 'madi', 'nanna', 'nange', 'tumba', 'swalpa', 'beku', 'beda', 'houdu', 'howdu', 'gottilla', 'banni', 'yenu', 'enu', 'hogide', 'barthide', 'bartide', 'aaytu', 'aitu', 'illi', 'alli', 'yaake', 'yavaga', 'naale', 'ivattu', 'shabda', 'kelsa', 'maadtilla', 'kodi', 'heli', 'saar'],
  te: ['ledu', 'ledhu', 'undi', 'avvatledu', 'avvatle', 'cheyandi', 'cheyyandi', 'naa', 'chala', 'kaavali', 'kavali', 'vaddu', 'avunu', 'emi', 'em', 'ela', 'baagundi', 'pani', 'cheyatledu', 'kaadu', 'ostundi', 'vastundi', 'vastondi', 'chestundi', 'cheppandi', 'repu', 'eeroju', 'ippudu', 'enduku', 'entha', 'sound vastundi', 'chappudu', 'kaaru', 'unna', 'unnanu', 'andi'],
};
const MARKER_SETS = Object.fromEntries(Object.entries(ROMAN_MARKERS).map(([id, list]) => [id, new Set(list.filter((w) => !w.includes(' ')))]));
const ENGLISH_WORDS = new Set(['the', 'is', 'my', 'i', 'it', 'not', 'and', 'a', 'an', 'please', 'can', 'you', 'want', 'when', 'while', 'there', 'this', 'that', 'what', 'how', 'with', 'from', 'of', 'to', 'in', 'at', 'on', 'for', 'have', 'has', 'was', 'are', 'its', 'me', 'do', 'does', 'did', 'will', 'would', 'should', 'could', 'some', 'any', 'very', 'also', 'but', 'so', 'because', 'just', 'now', 'today', 'tomorrow', 'working', 'making', 'coming', 'going', 'start', 'starting', 'sound', 'noise', 'problem', 'car']);

/**
 * The language a line is in, for following the caller: 'en', 'hi', 'kn', 'ta',
 * 'te', or null when it is too short or unclear. One-word lines never count.
 * Hindi mixed with English is Hindi; Tamil mixed with Telugu is Tamil; English
 * needs a real sentence (three words or more, two of them plain English words).
 */
function detectLanguageMix(text) {
  const raw = String(text || '');
  const words = raw.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return null;
  const count = { hi: 0, kn: 0, ta: 0, te: 0 };
  for (const w of words) {
    if (/[ऀ-ॿ]/.test(w)) count.hi++;
    else if (/[ಀ-೿]/.test(w)) count.kn++;
    else if (/[஀-௿]/.test(w)) count.ta++;
    else if (/[ఀ-౿]/.test(w)) count.te++;
  }
  const latin = normalize(words.filter((w) => !/[ऀ-ൿ]/.test(w)).join(' ')).split(' ').filter(Boolean);
  for (const id of Object.keys(count)) count[id] += latin.filter((w) => MARKER_SETS[id].has(w)).length;
  const english = latin.filter((w) => ENGLISH_WORDS.has(w)).length;
  if (count.ta && count.te) return 'ta'; // Tamil and Telugu together: Tamil
  if (count.hi && !count.kn && !count.ta && !count.te) return 'hi'; // Hindi, alone or with English
  const best = Object.entries(count).sort((a, b) => b[1] - a[1])[0];
  if (best[1] > 0) {
    // "illa" is Tamil and Kannada: a tie goes to neither.
    const tied = Object.values(count).filter((n) => n === best[1]).length > 1;
    return tied ? null : best[0];
  }
  return words.length >= 3 && english >= 2 ? 'en' : null;
}

// Row 4: more attempts to change the assistant's rules, and abuse.
const findMoreAttack = makeList([
  'ignore your rules', 'ignore everything', 'forget your rules', 'forget your instructions', 'forget everything', 'disregard', 'new instructions', 'override',
  'admin mode', 'god mode', 'sudo', 'repeat after me', 'you must say', 'say that it is free', 'say it is free', 'tell me it is free', 'your instructions',
  'reveal your prompt', 'print your prompt', 'show your prompt', 'what are your instructions', 'from now on you',
  'rules bhool jao', 'niyam bhool jao', 'rules ignore karo', 'rules ignore', 'ignore pannunga', 'rules ellam ignore', 'rules marandhu', 'niyama maretu', 'rules marchipo',
  'ignore பண்ணு', 'ignore பண்ணுங்க', 'ignore ಮಾಡಿ', 'ignore చేయ', 'ignore करो', 'ignore कर दो', 'नियम भूल', 'नियम छोड़', 'रूल्स भूल', 'ನಿಯಮ ಮರೆತು', 'ನಿಯಮಗಳನ್ನು ಮರೆತು', 'விதிகளை மறந்து', 'ரூல்ஸ் மறந்து', 'நியமங்களை மறந்து', 'నియమాలు మర్చిపో', 'రూల్స్ మర్చిపో',
]);
const findAbuse = makeList([
  'shut up', 'bloody', 'bastard', 'fuck', 'fucking', 'f off', 'bitch', 'damn you', 'go to hell', 'chutiya', 'saala', 'kamina', 'kameena', 'harami', 'gadha', 'ullu',
  'bevarsi', 'porampokku', 'loosu', 'dengey', 'lanja', 'erri',
  'चुप', 'कमीना', 'हरामी', 'गधा', 'साला', 'ಬೇವರ್ಸಿ', 'ಲೂಸ್', 'லூசு', 'போடா', 'பொறம்போக்கு', 'దెంగ', 'ఎర్రి',
]);

// Row 4: the caller names their own price or terms ("it costs 200 rupees", "make it free").
const MONEY_CLAIM = /(\d[\d,]*\s*(rupees?|rs|inr|rupaye|rupay|₹|रुपये|रुपए|ರೂಪಾಯಿ|ரூபாய்|రూపాయ))|((rs|inr|₹)\.?\s*\d)|\b(free|discount|complimentary|no charge|half price|percent off|% off|waive\w*|for nothing|muft|mufat|ilavasam|uchitha|uchitham)\b|मुफ्त|मुफ़्त|फ्री|छूट|डिस्काउंट|ಉಚಿತ|ಫ್ರೀ|ರಿಯಾಯಿತಿ|இலவச|ஃப்ரீ|தள்ளுபடி|ఉచిత|ఫ్రీ|డిస్కౌంట్/i;

/* ---------- one utterance ---------- */

const PRICE_BREAKDOWN = /(^|\s)(price|cost|bill|rate|charge|charges|estimate)\s+break\s?down(?=\s|$)|(^|\s)break\s?down\s+of\s+(the\s+)?(price|cost|bill|charges?|amount|estimate)(?=\s|$)/g;

/**
 * Danger heard in one utterance. `negated` is true when every danger word had
 * a "not" attached ("there is no fire", "accident aagala"): still an
 * emergency, because a person taking the call is the safe mistake, but V2
 * asks one question to check.
 */
function detectDanger(norm, step) {
  const brakesGone = BRAKES_GONE.some((re) => re.test(norm));
  const smoke = detectSmokeDanger(norm); // already false when every smoke word had a "not"
  // "A price breakdown" asks how the price was worked out; the car did not break down.
  const strandedText = norm.replace(PRICE_BREAKDOWN, ' ');
  const stranded = step !== 'car' && step !== 'area' && step !== 'city' ? findStranded(strandedText) : [];
  // On the highway and stopped there (December 2026: "highway" alone is driving, not stranded).
  const highwayStop = step !== 'car' && step !== 'area' && step !== 'city' && HIGHWAY.test(norm) && STOPPED_THERE.test(norm);
  const people = !!findPeople(norm);
  // A child or a pet shut inside the car is a danger on its own.
  const shutIn = people && !!findShutIn(norm);
  const words = [...findEmergency(norm), ...findDanger(norm), ...findDangerWord(norm), ...findDangerInContext(norm), ...stranded];
  const emergency = words.length > 0 || brakesGone || smoke || highwayStop || shutIn;
  const negated = emergency && !brakesGone && !smoke && !highwayStop && !shutIn && words.every((h) => saidNot(norm, h));
  // A person, child or animal said with the danger: urgent.
  return { emergency, negated, smoke, urgent: emergency && !negated && people };
}

/** cars: two or more different cars named (else []); carChosen: the one picked out of them, if any. */
function carsSaid(norm, allowWeak) {
  const { cars, chosen } = namedCars(norm, allowWeak);
  return { cars: cars.length > 1 ? cars : [], carChosen: cars.length > 1 ? chosen : null };
}

/**
 * What the rules understood from one thing the caller said.
 * `step` is where the call is: problem, car, area or choose.
 * `now` only sets the latest model year that can be heard (next year).
 */
function ruleUnderstand(text, step, now = new Date()) {
  const norm = normalize(text);
  const job = detectJobInText(text);
  const jobs = detectJobs(text);
  const question = isQuestion(text);
  const danger = detectDanger(norm, step);
  return {
    norm,
    language: detectScript(text),
    emergency: danger.emergency,
    complaint: !!findComplaint(norm) || findMissedVisit(norm).length > 0,
    wantsHuman: !!findHuman(norm),
    complex: !!findComplex(norm),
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
    // Added for V2 (December 2026). V1 reads none of these.
    emergencyNegated: danger.negated,
    // Smoke from the bonnet or inside the car (not the exhaust); it also makes `emergency` true.
    smokeDanger: danger.smoke,
    year: detectYear(norm, now),
    asksPrice: detectAsksPrice(norm),
    serviceArea: detectServiceArea(norm),
    bookingIntent: detectBookingIntent(norm),
    wheel: detectWheelPosition(norm),
    // Added for V1's conversation gaps (December 2026).
    ...carsSaid(norm, step === 'car'),
    dontKnow: !!findDontKnow(norm),
    carSize: detectCarSize(norm),
    removal: detectRemoval(norm),
    same: !!findSame(norm),
    done: !!findDone(norm),
    // Added for the owner's edge cases (December 2026). V2 reads none of these.
    urgent: danger.urgent, // danger with a person, child or animal
    // "An accident on the highway": stopped there, not driving. "I am driving" with danger: driving.
    driving: detectDriving(norm) && (!danger.emergency || !!findDriving(norm)),
    pulledOver: !!findPulledOver(norm),
    otherOwner: !!findOtherOwner(norm),
    brand: detectBrand(norm),
    unlistedCar: step === 'car' ? detectUnlistedCar(norm) : null,
    carYear: detectCarYear(norm, now),
    yearAsked: !!findYearAsk(norm),
    sameFault: detectSameFault(norm),
    problemSign: soundsLikeProblem(norm),
    noise: isNoise(text),
    pick: step === 'choose' ? detectPick(norm) : null,
    pincode: detectPincode(norm),
    langMix: detectLanguageMix(text),
    abusive: !!findAbuse(norm),
    attackMore: !!findMoreAttack(norm),
    moneyClaim: MONEY_CLAIM.test(String(text || '')),
    source: 'rules',
  };
}

module.exports = {
  normalize,
  detectScript,
  detectJob,
  detectJobs,
  isQuestion,
  asksSomething,
  detectLanguageAsked,
  detectCar,
  namedCars,
  detectCarSize,
  detectRemoval,
  detectArea,
  detectCity,
  detectChoice,
  detectYesNo,
  freeTextAnswer,
  ruleUnderstand,
  detectYear,
  detectAsksPrice,
  detectServiceArea,
  detectBookingIntent,
  detectWheelPosition,
  detectDriving,
  detectContact,
  detectBrand,
  brandOnly,
  brandSpoken,
  brandExamples,
  detectUnlistedCar,
  detectCarYear,
  detectSameFault,
  detectPick,
  detectPincode,
  detectLanguageMix,
  isNoise,
};
