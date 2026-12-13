'use strict';

/**
 * The on-demand voice agent (contracts/ondemand.md sections 3, 7, 9 and 10): a
 * small conductor with the same interface as server/voice/stub-conductor.js.
 * server/voice/session.js picks it when the session's claims say mode "ondemand".
 *
 *   createConductor({ callId, session: { lang, jobId, listen? }, emit, clock?, client?, reader?,
 *                     assignWaitMs?, modelTimeoutMs?, publish? })
 *     start() onFinal() onPartial() onPlayback() onSilence() onQueue() end()
 *     onSttFailure() onTiming() onUsage() pause() resume() inspect()
 *
 * The kind of call comes from the job:
 *   booking  draft or quoted: greet, (breakdown) the safety question first, the
 *            service questions, quote, every option read in one turn, the pick by
 *            voice, "Tap Pay on your screen", then on paid "Booked ..." and up to
 *            20 s for a mechanic (name and minutes) before a polite end
 *   ring     an answered (or still ringing) ring: the news not yet heard, from the job as it is now
 *   status   anything past paid: the job's news in one sentence, then "How can I help?"
 *
 * Understanding a turn: the rules below first (numbers, ordinals, names, brands,
 * prices, cheapest/best, yes/no, say that again, status and cancel words, in five
 * languages); Claude (agent-prompts.js) only for what they miss, under a time
 * limit. Claude never produces a price, brand or warranty: every amount is spoken
 * from the quote's paise (agent-phrases.js).
 *
 * "Say after commit": a line about a change is said only after its command succeeded.
 * Every call ends with exactly one call.summary (call-summary.js), dropped calls too.
 */

const rules = require('../rules');
const { makeList, yesNoFor } = require('../voice/lane-cascade');
const P = require('./agent-phrases');
const defaultClient = require('./agent-client');
const ring = require('./ring');
const events = require('./events');
const { createCallSummary } = require('./call-summary');
const prompts = require('./agent-prompts');
const partnersList = require('../data/partners.json').partners;

const realClock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };
const VP = require('../voice/prompts'); // the repair call's fillers ("Okay, one moment."), same voice and cache
const FILLERS = ['filler_1', 'filler_2', 'filler_3', 'filler_4'];
const msEnv = (name, fallback) => (Number.isFinite(Number(process.env[name])) && process.env[name] !== '' ? Number(process.env[name]) : fallback);
const LANGS = ['en', 'hi', 'ta']; // calls run in English, Hindi and Tamil only (13 Dec)
const ON_WAY = new Set(['assigned', 'en_route']);
const PAID_STATES = new Set(['paid', 'dispatching', 'assigned', 'en_route', 'arrived', 'started', 'completed', 'no_partner', 'partner_cancelled']);

/* ---------- the rules ---------- */

const L = {
  unsafe: makeList([
    'not safe', 'unsafe', 'highway', 'flyover', 'fly over', 'in traffic', 'middle of the road', 'danger', 'safe nahi', 'safe nahin', 'safe illa', 'safe ledu',
    'असुरक्षित', 'सुरक्षित नहीं', 'हाईवे', 'फ्लाईओवर', 'बीच सड़क', 'ಸುರಕ್ಷಿತವಾಗಿಲ್ಲ', 'ಹೈವೇ', 'ಫ್ಲೈಓವರ್', 'பாதுகாப்பா இல்ல', 'பாதுகாப்பாக இல்லை', 'ஹைவே', 'ஃப்ளைஓவர்',
    'సురక్షితంగా లేను', 'సేఫ్‌గా లేను', 'హైవే', 'ఫ్లైఓవర్',
  ]),
  repeat: makeList([
    'say that again', 'say again', 'repeat', 'once more', 'come again', 'what did you say', "didn't hear", 'didnt hear', "didn't catch", 'didnt catch', 'pardon', 'read again', 'tell again',
    'phir se bolo', 'phir se batao', 'fir se bolo', 'fir se batao', 'dobara', 'dubara', 'kya bola', 'kya kaha', 'फिर से बोलो', 'फिर से बताओ', 'फिर से बताइए', 'फिर से बोलिए', 'दोबारा', 'क्या बोला', 'क्या कहा',
    'ಮತ್ತೊಮ್ಮೆ', 'ಮತ್ತೆ ಹೇಳಿ', 'ಇನ್ನೊಮ್ಮೆ', 'ಇನ್ನೊಂದ್ಸಲ', 'மறுபடி சொல்லுங்க', 'திரும்ப சொல்லுங்க', 'இன்னொரு தடவை', 'మళ్ళీ చెప్పండి', 'మళ్లీ చెప్పండి', 'ఇంకోసారి',
  ]),
  show: makeList([
    'show me', 'show it', 'show them', 'on my screen', 'on the screen', 'on screen', 'send it', 'send me', 'screen pe', 'screen par', 'dikhao', 'dikha do',
    'स्क्रीन', 'दिखाओ', 'दिखा दो', 'दिखाइए', 'ಸ್ಕ್ರೀನ್', 'ತೋರಿಸಿ', 'ஸ்கிரீன்', 'காட்டுங்க', 'స్క్రీన్', 'చూపించండి',
  ]),
  cheap: makeList([
    'cheapest', 'cheap', 'cheaper', 'lowest', 'low price', 'least', 'budget', 'sasta', 'saste', 'sasti', 'kammi', 'kadime', 'takkuva',
    'सस्ता', 'सस्ती', 'सस्ते', 'सबसे कम', 'ಕಡಿಮೆ', 'ಕಮ್ಮಿ', 'ಅಗ್ಗ', 'குறைந்த', 'கம்மி', 'மலிவு', 'తక్కువ', 'చవక', 'చౌక',
  ]),
  best: makeList([
    'best', 'premium', 'top', 'most expensive', 'highest', 'longest warranty', 'sabse accha', 'sabse achha', 'sabse acchi',
    'सबसे अच्छा', 'सबसे अच्छी', 'बढ़िया', 'ಬೆಸ್ಟ್', 'ಒಳ್ಳೆಯದು', 'பெஸ்ட்', 'நல்லது', 'బెస్ట్', 'మంచిది',
  ]),
  middle: makeList(['middle', 'center', 'centre', 'beech', 'beech wala', 'beech wali', 'बीच', 'ಮಧ್ಯ', 'ನಡುವಿನ', 'நடு', 'நடுவுல', 'మధ్య']),
  last: makeList(['last', 'last one', 'aakhri', 'akhri', 'आखिरी', 'अंतिम', 'ಕೊನೆಯ', 'கடைசி', 'చివరి']),
  expensive: makeList(['expensive', 'costly', 'discount', 'too much', 'reduce', 'mehenga', 'mehnga', 'kam karo', 'महंगा', 'महँगा', 'डिस्काउंट', 'कम करो', 'ದುಬಾರಿ', 'ಡಿಸ್ಕೌಂಟ್', 'விலை அதிகம்', 'தள்ளுபடி', 'ఖరీదు', 'డిస్కౌంట్']),
  howLong: makeList([
    'how long', 'how much time', 'when will', 'where is', 'where s', 'wheres', 'eta', 'how far', 'when is he', 'when is she', 'when are they', 'reached',
    'kitna time', 'kitni der', 'kab tak', 'kab aayega', 'kab aayenge', 'kahan hai', 'kaha hai', 'कितना समय', 'कितनी देर', 'कब तक', 'कब आएगा', 'कब आएंगे', 'कहाँ है', 'कहां है', 'कहाँ हैं', 'कहां हैं',
    'ಎಷ್ಟು ಹೊತ್ತು', 'ಎಲ್ಲಿದ್ದಾರೆ', 'ಯಾವಾಗ ಬರ್ತಾರೆ', 'ಯಾವಾಗ ಬರುತ್ತಾರೆ', 'எவ்வளவு நேரம்', 'எங்க இருக்காங்க', 'எப்போ வருவாங்க', 'ఎంత సమయం', 'ఎక్కడ ఉన్నారు', 'ఎప్పుడు వస్తారు',
  ]),
  cancel: makeList([
    'cancel', 'cancellation', 'call off', 'dont want it', 'don t want it', 'do not want it', 'nahi chahiye', 'nahin chahiye', 'cancel kar', 'cancel karo',
    'कैंसिल', 'कैंसल', 'कैन्सल', 'रद्द', 'नहीं चाहिए', 'ಕ್ಯಾನ್ಸಲ್', 'ರದ್ದು', 'கேன்சல்', 'ரத்து', 'క్యాన్సిల్', 'రద్దు',
  ]),
  refund: makeList([
    'refund', 'money back', 'my money', 'paisa wapas', 'paise wapas', 'paisa vapas', 'paise vapas', 'पैसे वापस', 'पैसा वापस', 'रिफंड',
    'ರಿಫಂಡ್', 'ಹಣ ವಾಪಸ್', 'ரீஃபண்ட்', 'பணம் திரும்ப', 'రీఫండ్', 'డబ్బు తిరిగి',
  ]),
  mechanic: makeList(['mechanic', 'मैकेनिक', 'मिस्त्री', 'ಮೆಕ್ಯಾನಿಕ್', 'மெக்கானிக்', 'మెకానిక్']),
  callWord: makeList(['call', 'talk', 'speak', 'connect', 'number', 'phone', 'baat', 'बात', 'नंबर', 'फ़ोन', 'फोन', 'ಮಾತಾಡ', 'ಕಾಲ್', 'பேச', 'கால்', 'మాట్లాడ', 'కాల్']),
  keepTrying: makeList([
    'keep trying', 'keep looking', 'keep searching', 'try again', 'search again', 'look again', 'koshish karo', 'dhundte raho', 'dhoondte raho',
    'कोशिश', 'ढूँढते रहो', 'ढूंढते रहो', 'फिर से ढूँढो', 'ಹುಡುಕುತ್ತಿರಿ', 'ಹುಡುಕಿ', 'தேடுங்க', 'தொடர்ந்து தேடு', 'వెతకండి', 'వెతుకుతూ ఉండండి',
  ]),
  wait: makeList(["i'll wait", 'ill wait', 'i will wait', 'i can wait', 'wait', 'no problem', 'its fine', 'it s fine', 'okay i ll wait', 'intezaar', 'इंतज़ार', 'इंतजार', 'रुक', 'ಕಾಯುತ್ತೇನೆ', 'ಕಾಯ್ತೀನಿ', 'காத்திருக்கேன்', 'வெயிட்', 'వేచి ఉంటాను', 'వెయిట్']),
  bye: makeList([
    'bye', 'goodbye', 'thank you', 'thanks', 'that s all', 'thats all', 'nothing else', 'no thanks', 'all good', 'dhanyavad', 'dhanyawad', 'shukriya', 'bas itna',
    'धन्यवाद', 'शुक्रिया', 'बस इतना', 'और कुछ नहीं', 'ಧನ್ಯವಾದ', 'ಅಷ್ಟೇ', 'ಏನೂ ಇಲ್ಲ', 'நன்றி', 'அவ்வளவுதான்', 'ஒண்ணும் இல்ல', 'ధన్యవాదాలు', 'అంతే', 'ఏమీ లేదు',
  ]),
  wrongLocation: makeList(['wrong location', 'wrong address', 'location is wrong', 'address is wrong', 'not my location', 'galat location', 'galat address', 'गलत लोकेशन', 'गलत पता', 'ತಪ್ಪು ಲೊಕೇಶನ್', 'தவறான லொகேஷன்', 'తప్పు లొకేషన్']),
  notMyCar: makeList(['not my car', 'wrong car', 'different car', 'another car', 'meri gaadi nahi', 'meri car nahi', 'मेरी गाड़ी नहीं', 'दूसरी गाड़ी', 'ನನ್ನ ಕಾರು ಅಲ್ಲ', 'என் கார் இல்ல', 'నా కారు కాదు']),
  now: makeList(['now', 'right now', 'immediately', 'asap', 'abhi', 'turant', 'अभी', 'तुरंत', 'ಈಗ', 'ಈಗಲೇ', 'இப்போ', 'இப்போவே', 'இப்பவே', 'இப்போது', 'ఇప్పుడు', 'ఇప్పుడే']),
  // "Is someone free?" before paying (answered from dispatch's own rules, agent-client availability).
  // "How much?": the price of what's on offer (not "how much time", which is how_long).
  price: makeList([
    'how much', 'what s the price', 'whats the price', 'what is the price', 'price', 'cost', 'costs', 'charges', 'charge', 'rate', 'total', 'how many rupees',
    'kitna', 'kitne', 'kitne ka', 'kitne paise', 'kitna paisa', 'daam', 'keemat', 'कितना', 'कितने', 'कितने का', 'कितने पैसे', 'दाम', 'कीमत', 'प्राइस',
    'evlo', 'evvalavu', 'evalo', 'enna vilai', 'vilai', 'எவ்வளவு', 'எவ்ளோ', 'எவ்வளோ', 'விலை', 'ரேட்', 'பிரைஸ்', 'காசு',
  ]),
  available: makeList([
    'available', 'availability', 'anyone free', 'someone free', 'anybody free', 'how soon', 'how quickly', 'how fast can',
    'when can someone', 'when can you come', 'can someone come', 'can you come now', 'free now', 'free right now',
    'available hai', 'koi free', 'koi khali', 'kitni jaldi', 'abhi aa sakte', 'उपलब्ध', 'अवेलेबल', 'अवेलबल', 'कोई फ्री', 'कोई खाली', 'कितनी जल्दी', 'आ सकते',
    'ಲಭ್ಯ', 'ಅವೈಲಬಲ್', 'ಅವೇಲೆಬಲ್', 'ಯಾರಾದ್ರೂ ಇದ್ದಾರಾ', 'ಯಾರಾದರೂ ಇದ್ದಾರಾ', 'ಎಷ್ಟು ಬೇಗ', 'ಫ್ರೀ ಇದ್ದಾರಾ',
    'அவைலபிள்', 'அவைலபிலிட்டி', 'அவெய்லபிள்', 'அவைலபிளா', 'யாராவது இருக்காங்களா', 'ஆள் இருக்காங்களா', 'ஆள் இருக்கா', 'எவ்வளவு சீக்கிரம்', 'ஃப்ரீயா இருக்காங்களா',
    'అందుబాటు', 'అవైలబుల్', 'అవేలబుల్', 'ఎవరైనా ఉన్నారా', 'ఎంత త్వరగా', 'ఫ్రీగా ఉన్నారా',
  ]),
  wash: makeList(['wash', 'washing', 'clean', 'cleaning', 'dhulai', 'safai', 'वॉश', 'वाश', 'धुलाई', 'सफाई', 'ವಾಶ್', 'ತೊಳೆ', 'வாஷ்', 'கழுவ', 'వాష్', 'కడగ']),
  battery: makeList(['battery', 'batery', 'बैटरी', 'ಬ್ಯಾಟರಿ', 'பேட்டரி', 'బ్యాటరీ']),
  otherService: makeList([
    'ac', 'a c', 'air conditioning', 'repair', 'servicing', 'general service', 'insurance', 'brakes', 'engine', 'denting', 'painting', 'dent', 'oil change', 'clutch',
    'एसी', 'इंश्योरेंस', 'सर्विसिंग', 'रिपेयर', 'डेंटिंग', 'ಎಸಿ', 'ಸರ್ವಿಸಿಂಗ್', 'ರಿಪೇರಿ', 'ஏசி', 'சர்வீசிங்', 'ரிப்பேர்', 'ఏసీ', 'సర్వీసింగ్', 'రిపేర్',
  ]),
};

const BD_KINDS = [
  ['tow', makeList(['tow', 'towing', 'tow truck', 'टोइंग', 'टो', 'ಟೋಯಿಂಗ್', 'டோயிங்', 'టోయింగ్'])],
  ['flat', makeList(['flat', 'puncture', 'punctured', 'tyre', 'tire', 'spare', 'पंक्चर', 'पंचर', 'टायर', 'ಪಂಕ್ಚರ್', 'ಟೈರ್', 'பஞ்சர்', 'டயர்', 'పంక్చర్', 'టైర్'])],
  ['lock', makeList(['locked', 'lock', 'key inside', 'keys inside', 'locked out', 'chabi', 'chaabi', 'चाबी', 'लॉक', 'ಕೀ', 'ಲಾಕ್', 'சாவி', 'லாக்', 'తాళం', 'లాక్'])],
  ['fuel', makeList(['fuel', 'out of petrol', 'out of diesel', 'no petrol', 'petrol khatam', 'petrol khatam', 'tank empty', 'पेट्रोल खत्म', 'पेट्रोल ख़त्म', 'तेल खत्म', 'ಪೆಟ್ರೋಲ್ ಖಾಲಿ', 'பெட்ரோல் தீர்ந்து', 'పెట్రోల్ అయిపోయింది'])],
  ['jump', makeList(["won't start", 'wont start', 'not starting', 'will not start', 'doesn t start', 'doesnt start', 'dead', 'jump', 'start nahi', 'start nahin', 'स्टार्ट नहीं', 'ಸ್ಟಾರ್ಟ್ ಆಗ್ತಿಲ್ಲ', 'ಸ್ಟಾರ್ಟ್ ಆಗುತ್ತಿಲ್ಲ', 'ஸ்டார்ட் ஆகல', 'ஸ்டார்ட் ஆகலை', 'స్టార్ట్ అవ్వట్లేదు', 'స్టార్ట్ కావట్లేదు'])],
  ['not_sure', makeList(["don't know", 'dont know', 'not sure', 'no idea', 'pata nahi', 'pata nahin', 'पता नहीं', 'मालूम नहीं', 'ಗೊತ್ತಿಲ್ಲ', 'தெரியல', 'தெரியாது', 'తెలియదు'])],
];
const BD_JOB = { jump: 'bd-jump', flat: 'bd-flat', lock: 'bd-lock', fuel: 'bd-fuel', tow: 'bd-tow', not_sure: 'bd-check' };
const breakdownWords = makeList(['breakdown', 'break down', 'broke down', 'broken down', 'stuck', 'stranded', 'ब्रेकडाउन', 'बंद हो गई', 'ಬ್ರೇಕ್‌ಡೌನ್', 'பிரேக்டவுன்', 'బ్రేక్‌డౌన్']);
const FUELS = [
  ['petrol', makeList(['petrol', 'पेट्रोल', 'ಪೆಟ್ರೋಲ್', 'பெட்ரோல்', 'పెట్రోల్'])],
  ['diesel', makeList(['diesel', 'डीज़ल', 'डीजल', 'ಡೀಸೆಲ್', 'டீசல்', 'డీజిల్'])],
  ['cng', makeList(['cng', 'सीएनजी', 'gas'])],
  ['electric', makeList(['electric', 'ev', 'इलेक्ट्रिक'])],
];

const NAME_LISTS = {
  'wash-deep': makeList(['deep', 'deep clean', 'डीप', 'ಡೀಪ್', 'டீப்', 'డీప్']),
  'wash-full': makeList(['inside', 'full', 'andar', 'interior', 'अंदर', 'फुल', 'इनसाइड', 'ಒಳಗೆ', 'ಇನ್ಸೈಡ್', 'ಫುಲ್', 'உள்ள', 'இன்சைட்', 'ஃபுல்', 'లోపల', 'ఇన్‌సైడ్', 'ఫుల్']),
  'wash-foam': makeList(['foam', 'outside', 'outer', 'bahar', 'बाहर', 'फोम', 'ಫೋಮ್', 'ಹೊರಗೆ', 'ஃபோம்', 'வெளியே', 'ఫోమ్', 'బయట']),
};
const BRAND_LISTS = {
  livguard: makeList(['livguard', 'liv guard', 'live guard', 'livgard', 'लिवगार्ड', 'लिव गार्ड', 'ಲಿವ್‌ಗಾರ್ಡ್', 'ಲಿವ್ಗಾರ್ಡ್', 'லிவ்கார்டு', 'லிவ்கார்ட்', 'లివ్‌గార్డ్', 'లివ్గార్డ్']),
  exide: makeList(['exide', 'exid', 'exite', 'एक्साइड', 'एक्सआइड', 'ಎಕ್ಸೈಡ್', 'எக்ஸைடு', 'எக்சைடு', 'ఎక్సైడ్']),
  amaron: makeList(['amaron', 'amron', 'amaran', 'अमरोन', 'अमारोन', 'अमरॉन', 'अमारॉन', 'ಅಮರಾನ್', 'ಅಮರೋನ್', 'அமரான்', 'అమరాన్']),
};
const ORDINALS = [
  makeList(['first', '1st', 'pehla', 'pahla', 'pehli', 'पहला', 'पहली', 'पहले', 'ಮೊದಲ', 'ಮೊದಲನೇ', 'முதல்', 'முதலாவது', 'మొదటి', 'మొదటిది']),
  makeList(['second', '2nd', 'dusra', 'doosra', 'dusri', 'doosri', 'दूसरा', 'दूसरी', 'दूसरे', 'ಎರಡನೇ', 'இரண்டாவது', 'ரெண்டாவது', 'రెండవ', 'రెండో', 'రెండోది']),
  makeList(['third', '3rd', 'teesra', 'tisra', 'teesri', 'तीसरा', 'तीसरी', 'तीसरे', 'ಮೂರನೇ', 'மூன்றாவது', 'மூணாவது', 'మూడవ', 'మూడో', 'మూడోది']),
];
const NUMBER_WORDS = [
  ['1', 'one', 'ek', 'एक', '१', 'ಒಂದು', 'ஒன்று', 'ஒண்ணு', 'ఒకటి'],
  ['2', 'two', 'दो', '२', 'ಎರಡು', 'இரண்டு', 'ரெண்டு', 'రెండు'], // "do" alone is English too: only "do number" / "do wala" below
  ['3', 'three', 'teen', 'तीन', '३', 'ಮೂರು', 'மூன்று', 'மூணு', 'మూడు'],
];

const amountOf = (o) => (o.totalPaise != null ? o.totalPaise : o.payNowPaise || 0);
const firstOf = (finders, norm) => {
  for (const [name, find] of finders) if (find(norm)) return name;
  return null;
};

/** Which option the caller picked, by the rules: an index, or null. */
function pickIndex(norm, raw, options, { question = false } = {}) {
  const n = options.length;
  if (!n) return null;
  const hits = new Set();
  options.forEach((o, i) => {
    const find = NAME_LISTS[o.id] || (o.brand && BRAND_LISTS[String(o.brand).toLowerCase()]);
    if (find && find(norm)) hits.add(i);
  });
  // "Inside and outside" names the full wash, not the foam wash too.
  const iFull = options.findIndex((o) => o.id === 'wash-full');
  const iFoam = options.findIndex((o) => o.id === 'wash-foam');
  if (iFull >= 0 && iFoam >= 0 && hits.has(iFull) && hits.has(iFoam) && hits.size === 2 && !/foam|फोम/.test(norm)) hits.delete(iFoam);
  if (hits.size === 1) return [...hits][0];
  if (hits.size > 1) return null;
  // A price: "the 499 one", "4,400 wala".
  const nums = (String(raw).match(/\d[\d,]*/g) || []).map((s) => Number(s.replace(/,/g, ''))).filter((x) => x > 3);
  for (const num of nums) {
    options.forEach((o, i) => {
      if (Math.round(amountOf(o) / 100) === num || Math.round((o.payNowPaise || 0) / 100) === num) hits.add(i);
    });
  }
  if (hits.size === 1) return [...hits][0];
  if (hits.size > 1) return null;
  if (!question && n > 1) {
    const cheap = !!L.cheap(norm);
    const best = !!L.best(norm);
    if (cheap !== best) {
      const by = options.map((o, i) => [amountOf(o), i]).sort((a, b) => a[0] - b[0]);
      return cheap ? by[0][1] : by[by.length - 1][1];
    }
  }
  if (n === 3 && L.middle(norm)) return 1;
  if (n > 1 && L.last(norm)) return n - 1;
  const ords = ORDINALS.map((find) => !!find(norm));
  if (ords.filter(Boolean).length === 1) {
    const i = ords.indexOf(true);
    return i < n ? i : null;
  }
  const m = /(?:number|option|no|नंबर|नम्बर)\s*([1-3])(?:\s|$)/.exec(norm) || /(?:^|\s)([1-3])\s*(?:number|no|नंबर|नम्बर|wala|wali|vala|vali|वाला|वाली)/.exec(norm);
  if (m) return Number(m[1]) - 1 < n ? Number(m[1]) - 1 : null;
  const hm = /(?:^|\s)(ek|do|teen|एक|दो|तीन)\s*(?:number|no|wala|wali|vala|vali|नंबर|नम्बर|वाला|वाली)/.exec(norm);
  if (hm) {
    const i = { ek: 0, do: 1, teen: 2, 'एक': 0, 'दो': 1, 'तीन': 2 }[hm[1]];
    return i < n ? i : null;
  }
  const words = norm.split(' ');
  if (words.length <= 3) {
    const h = NUMBER_WORDS.map((list) => words.some((w) => list.includes(w)));
    if (h.filter(Boolean).length === 1) {
      const i = h.indexOf(true);
      return i < n ? i : null;
    }
  }
  return null;
}

/** Everything the rules hear in one turn. The stage decides what counts. */
function readRules(text, { stage = 'other', options = [] } = {}) {
  const raw = String(text || '');
  const norm = rules.normalize(raw);
  const question = rules.isQuestion(raw);
  const d = rules.ruleUnderstand(raw, 'car'); // 'car': "broke down" alone is not an emergency here
  const service = L.battery(norm) ? 'battery' : L.wash(norm) ? 'wash' : breakdownWords(norm) || firstOf(BD_KINDS.slice(0, 5), norm) ? 'breakdown' : null;
  const car = rules.detectCar(norm, true);
  return {
    norm,
    question,
    unsafe: Boolean((d.emergency && !d.emergencyNegated) || L.unsafe(norm)),
    person: Boolean(d.wantsHuman),
    repeat: Boolean(L.repeat(norm)),
    show: Boolean(L.show(norm)),
    pickIndex: options.length ? pickIndex(norm, raw, options, { question }) : null,
    yesNo: stage === 'confirm_cancel' ? yesNoFor(norm, raw, 'confirm_cancel') : rules.detectYesNo(norm, question),
    expensive: Boolean(L.expensive(norm)),
    howLong: Boolean(L.howLong(norm)),
    cancel: Boolean(L.cancel(norm)),
    refund: Boolean(L.refund(norm)),
    callMechanic: Boolean(L.mechanic(norm) && L.callWord(norm)),
    keepTrying: Boolean(L.keepTrying(norm)),
    wait: Boolean(L.wait(norm)),
    bye: Boolean(L.bye(norm)),
    wrongLocation: Boolean(L.wrongLocation(norm)),
    notMyCar: Boolean(L.notMyCar(norm)),
    now: Boolean(L.now(norm)),
    available: Boolean(L.available(norm)),
    price: Boolean(L.price(norm)) && !L.howLong(norm),
    service,
    otherService: !service && Boolean(L.otherService(norm)),
    bdKind: firstOf(BD_KINDS, norm),
    fuel: firstOf(FUELS, norm),
    car: car && car.known ? { name: car.name, segment: car.segment } : null,
  };
}

/** What the rules make of a turn at this stage: { intent, optionIndex?, kind? } or null (ask Claude). */
function intentFor(u, stage, { options = [], jobState = null } = {}) {
  if (u.unsafe) return { intent: 'unsafe' };
  if (u.person) return { intent: 'person' };
  switch (stage) {
    case 'service':
      if (u.service) return { intent: `service_${u.service}` };
      if (u.otherService) return { intent: 'other_service' };
      if (u.available) return { intent: 'availability' };
      if (u.repeat) return { intent: 'repeat' };
      if (u.bye || u.yesNo === 'no') return { intent: 'bye' };
      return null;
    case 'safety':
      if (u.repeat) return { intent: 'repeat' };
      if (u.yesNo === 'yes') return { intent: 'yes' };
      if (u.yesNo === 'no') return { intent: 'unsafe' };
      if (u.available) return { intent: 'availability' };
      return null;
    case 'bd_kind':
      if (u.bdKind) return { intent: 'breakdown_kind', kind: u.bdKind };
      if (u.repeat) return { intent: 'repeat' };
      if (u.available) return { intent: 'availability' };
      return null;
    case 'fuel':
      if (u.fuel) return { intent: 'fuel' };
      if (u.repeat) return { intent: 'repeat' };
      if (u.available) return { intent: 'availability' };
      return null;
    case 'car':
    case 'tow_to':
    case 'when':
    case 'symptoms':
      if (u.repeat) return { intent: 'repeat' };
      if (u.available) return { intent: 'availability' }; // a question, not the answer
      return { intent: 'free' }; // any answer will do
    case 'pick':
    case 'pay':
      if (u.repeat) return { intent: 'repeat' };
      if (u.pickIndex != null) return { intent: 'pick', optionIndex: u.pickIndex };
      if (u.available) return { intent: 'availability' };
      if (u.price && !u.expensive) return { intent: 'price' };
      if (u.show) return { intent: 'show_screen' };
      if (options.length === 1 && u.yesNo && !u.cancel) return { intent: u.yesNo };
      if (u.cancel) return { intent: 'cancel' };
      if (u.expensive) return { intent: 'too_expensive' };
      if (u.wrongLocation) return { intent: 'wrong_location' };
      if (u.notMyCar) return { intent: 'not_my_car' };
      if (stage === 'pay' && (u.yesNo === 'yes' || u.wait)) return { intent: 'ack' };
      return null;
    case 'pay_failed':
    case 'confirm_cancel':
    case 'offer_person':
    case 'refund_cancel_q':
      if (u.repeat) return { intent: 'repeat' };
      if (u.yesNo) return { intent: u.yesNo };
      if (stage !== 'confirm_cancel' && u.cancel) return { intent: 'cancel' };
      return null;
    case 'paid_wait':
      if (u.cancel) return { intent: 'cancel' };
      if (u.howLong || u.available) return { intent: 'how_long' };
      return { intent: 'ack' };
    case 'no_partner_choice':
      if (u.keepTrying || u.wait) return { intent: 'keep_trying' };
      if (u.cancel || u.refund) return { intent: 'cancel' };
      if (u.repeat) return { intent: 'repeat' };
      return null;
    case 'late_choice':
      if (u.cancel || u.refund) return { intent: 'cancel' };
      if (u.wait || u.yesNo === 'no' || u.keepTrying || u.yesNo === 'yes') return { intent: 'wait' };
      if (u.howLong) return { intent: 'how_long' };
      return null;
    default: // status, anything_else
      if (u.howLong || u.available) return { intent: 'how_long' };
      if (u.cancel) return { intent: 'cancel' };
      if (u.refund) return { intent: 'refund' };
      if (u.callMechanic) return { intent: 'call_mechanic' };
      if (u.keepTrying && jobState === 'no_partner') return { intent: 'keep_trying' };
      if (u.repeat) return { intent: 'repeat' };
      if (u.bye || u.yesNo === 'no') return { intent: 'bye' };
      if (u.yesNo === 'yes') return { intent: 'yes' };
      return null;
  }
}

const GLOSS = {
  pick: (o) => `(picked ${o ? P.optionName(o) : 'an option'})`,
  yes: '(yes)', no: '(no)', repeat: '(say that again)', show_screen: '(show it on my screen)', unsafe: '(not safe)', person: '(a person, please)',
  how_long: '(how long?)', cancel: '(cancel)', refund: '(about the refund)', call_mechanic: '(call the mechanic)', keep_trying: '(keep trying)', wait: "(I'll wait)",
  bye: "(that's all)", too_expensive: '(too expensive)', ack: '(okay)', free: '(answered)', availability: '(is someone free?)',
};

/** Steps before paying, where "is someone free?" is answered (or remembered for the options turn). */
const BEFORE_PAY = new Set(['service', 'safety', 'bd_kind', 'fuel', 'car', 'tow_to', 'when', 'symptoms', 'pick', 'pay']);

/* ---------- the agent ---------- */

const STAGE_OF = {
  service: 'service', safety: 'safety', car: 'details', bd_kind: 'details', tow_to: 'details', when: 'details', fuel: 'details', symptoms: 'details',
  pick: 'pick', pay: 'pick', pay_failed: 'yes_no', paid_wait: 'other', status: 'status', anything_else: 'status', confirm_cancel: 'cancel',
  no_partner_choice: 'status', late_choice: 'status', offer_person: 'yes_no', refund_cancel_q: 'yes_no',
};

function clockTime(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t + 5.5 * 3600 * 1000);
  const h = d.getUTCHours();
  return `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, '0')} ${h >= 12 ? 'pm' : 'am'}`;
}

const isPaid = (j) => Boolean(j && ((j.payment && j.payment.status === 'paid') || PAID_STATES.has(j.state)));
const carWord = (car) => {
  if (!car || !car.name) return null;
  const parts = String(car.name).split(' ');
  return parts.length > 1 ? parts.slice(1).join(' ') : car.name;
};

function createAgent({
  callId,
  session = {},
  emit,
  clock = realClock,
  client = defaultClient,
  reader,
  assignWaitMs = 0, // 0: say we're searching nearby and end the call; CarFix rings back when someone accepts
  modelTimeoutMs = Number(process.env.CARFIX_OD_MODEL_TIMEOUT_MS) || 2500,
  // A reply that is really late (Claude, a car look-up, a free-mechanic check) gets "Okay, one moment."
  // at fillAfterMs, then one "Still checking" fillAgainMs later. The reply carries on the same
  // generation, so it never cuts the filler off. 0 turns fillers off.
  fillAfterMs = msEnv('CARFIX_FILLER_AFTER_MS', 3000),
  fillAgainMs = msEnv('CARFIX_FILLER_AGAIN_MS', 5000),
  publish = null,
  log = console,
}) {
  const lang = LANGS.includes(session.lang) ? session.lang : 'en';
  const jobId = session.jobId || null;
  const read = reader === undefined ? prompts.defaultReader() : reader;
  // Every Claude reply's tokens go on this call's summary (its cost on the desk).
  const onUsage = (u, m) => sum.claude(u, m);
  const sum = createCallSummary({
    callId,
    jobId,
    lang,
    clock,
    publish,
    translate: read && read.translate ? (t) => read.translate(t, { onUsage }) : null,
    model: (read && read.model) || null,
    promptVersion: prompts.PROMPT_VERSION || null,
  });
  if (session.listen === 'client') sum.set({ browserSpeech: true });

  let job = null;
  let kind = 'booking';
  let stage = 'start';
  let genId = 0;
  let speaking = null;
  let over = false;
  let holding = false;
  let finished = null;
  let opN = 0;
  let chain = Promise.resolve();
  const st = {
    unclear: 0, // picks in a row that nobody understood
    statusUnclear: 0,
    pickSilences: 0,
    kindTries: 0,
    carTries: 0, // car names neither the rules nor Claude could size
    payFailures: 0,
    onScreen: false,
    lastAsk: null, // { key, params } or 'options'
    turnStartedAt: null,
    fallbackNext: false,
    outcome: null,
    newsGiven: false,
    waitTimer: null,
    cancelReason: 'changed_mind',
    keepTries: 0,
    lastCaller: '',
    offerReason: null,
    availAsked: false, // "is someone free?" heard before paying
    availSaid: false, // and answered
    payUnclear: 0, // turns at the Pay step that nobody understood
  };

  const op = () => `${callId}-${++opN}`;
  const ln = (key, params) => P.line(lang, key, params);
  const serial = (fn) => {
    chain = chain.then(fn).catch((err) => log.error(`[ondemand-agent] ${String(callId).slice(0, 10)}: ${err.stack || err}`));
    return chain;
  };

  /* ----- speaking ----- */

  function say(parts, { promptId = 'od' } = {}) {
    if (over) return;
    const list = parts.filter(Boolean);
    if (!list.length) return;
    const text = list.map((p) => p.text).join(' ');
    const en = list.map((p) => p.en).join(' ');
    const f = stopFill();
    // A filler was said this turn, nothing newer since, and the caller did not talk over it.
    const carryOn = Boolean(f && f.genId === genId && speaking && speaking.filler && speaking.genId === genId);
    if (!carryOn) genId += 1;
    const base = carryOn ? f.next : 0;
    const sentences = text.split(/(?<=[.?!।])\s+/).filter(Boolean);
    const clauses = sentences.map((t, i) => ({ clauseId: base + i, text: t }));
    speaking = { genId, lastClauseId: base + clauses.length - 1 };
    emit({ type: 'state', value: 'speaking' });
    emit({ type: 'say', genId, promptId, lang, lane: 'template', clauses, cache: false });
    sum.agent(text, en);
    if (st.turnStartedAt != null) {
      sum.firstWord(clock.now() - st.turnStartedAt);
      st.turnStartedAt = null;
    }
    if (st.fallbackNext) {
      sum.count('fallbackReplies');
      st.fallbackNext = false;
    }
  }

  /* ----- fillers: only for a reply that is really late ----- */

  let fillTurn = 0;
  function startFill() {
    stopFill();
    if (!fillAfterMs || over || holding) return null;
    const t = { timer: null, count: 0, genId: null, next: 0 };
    st.fill = t;
    const fire = () => {
      t.timer = null;
      if (st.fill !== t || over || holding || stage === 'ended') return;
      if (t.genId == null) {
        genId += 1;
        t.genId = genId;
      } else if (t.genId !== genId) return;
      const id = t.count === 0 ? FILLERS[fillTurn++ % FILLERS.length] : 'still_1';
      const clauseId = t.next;
      t.next += 1;
      t.count += 1;
      speaking = { genId, lastClauseId: -1, filler: true }; // the reply says when this generation is done
      emit({ type: 'state', value: 'speaking' });
      emit({ type: 'say', genId, promptId: 'v1.thinking_ack', lang, lane: 'template', clauses: [{ clauseId, text: VP.text(id, lang) }], cache: true });
      sum.count('fillers');
      if (t.count === 1 && fillAgainMs) t.timer = clock.setTimeout(fire, fillAgainMs);
    };
    t.timer = clock.setTimeout(fire, fillAfterMs);
    return t;
  }

  /** Stops this turn's fillers; returns them if any was said ({ genId, next }) so the reply can carry on. */
  function stopFill() {
    const t = st.fill;
    if (!t) return null;
    if (t.timer) clock.clearTimeout(t.timer);
    t.timer = null;
    st.fill = null;
    return t.genId == null ? null : t;
  }

  function listening() {
    if (!over && !holding) emit({ type: 'state', value: 'listening' });
  }

  function ask(stageName, prefix, key, params) {
    stage = stageName;
    st.lastAsk = { key, params };
    say([...prefix, ln(key, params)], { promptId: key });
  }

  /* ----- ending ----- */

  function cleanup() {
    if (st.waitTimer) clock.clearTimeout(st.waitTimer);
    st.waitTimer = null;
    events.off(onEvent);
    ring.unregister(jobId, callId);
  }

  function outcomeFor(reason) {
    if (st.outcome && st.outcome !== 'paid') return st.outcome;
    if (kind === 'booking') {
      if (st.outcome === 'paid' || isPaid(job)) return 'paid';
      if (reason === 'connection_lost' || reason === 'abandoned') return 'dropped';
      // Hung up after the options: where in the funnel says more than "hung up".
      if (job && job.chosenOptionId) return 'picked_not_paid';
      if (job && job.state === 'quoted') return 'quoted_not_picked';
      return 'hung_up';
    }
    if (reason === 'connection_lost' || reason === 'abandoned') return 'dropped';
    return st.newsGiven ? 'status_given' : 'hung_up';
  }

  function finish(reason) {
    if (finished) return finished;
    over = true;
    cleanup();
    finished = sum.finish({ outcome: outcomeFor(reason) });
    return finished;
  }

  /** The agent ends the call itself (after its last words). */
  function endCall(reason) {
    if (over) return;
    stage = 'ended';
    emit({ type: 'ended', reason, caseRef: job ? job.ref || null : null });
    finish(reason);
  }

  function goodbye(prefix = [], reason = 'caller_done') {
    say([...prefix, ln('goodbye')], { promptId: 'goodbye' });
    endCall(reason);
  }

  /* ----- job commands ----- */

  async function refresh() {
    const j = await client.getJob(jobId);
    if (j) job = j;
    return job;
  }

  async function update(facts) {
    let r = await client.updateJob({ opId: op(), jobId, expectedVersion: job.version, ...facts });
    if (!r.ok && r.error === 'stale_version') {
      await refresh();
      r = await client.updateJob({ opId: op(), jobId, expectedVersion: job.version, ...facts });
    }
    if (r.ok && r.job) job = r.job;
    else job = { ...job, ...facts }; // the call goes on; the facts are said again before quoting
    return r;
  }

  async function handOver(reason, { urgent = false, lineKey = 'handover', params, prefix = [] } = {}) {
    if (lineKey) say([...prefix, ln(lineKey, params)], { promptId: 'handover' });
    if (jobId) await client.handover({ opId: op(), jobId, reason });
    sum.set({ handover: { reason } });
    st.outcome = 'handover';
    holding = true;
    stage = 'holding';
    emit({
      type: 'handoff',
      ticket: {
        kind: urgent ? 'emergency' : 'wants_human',
        urgent,
        lang,
        packet: { callId, jobId, ref: job ? job.ref || null : null, service: job ? job.service : null, reason, triggerPhrase: st.lastCaller.slice(0, 200), lang },
      },
    });
  }

  async function unsafeFlow(text) {
    if (job && job.service === 'breakdown') await update({ safety: { asked: true, safe: false, notes: String(text).slice(0, 200) } });
    // safe:false already flags it in jobs.js; a flag that is open is not added twice.
    if (jobId && !(job.flags || []).some((f) => f.reason === 'safety' && !f.resolvedAt)) await client.flag({ opId: op(), jobId, reason: 'safety' });
    return handOver('safety', { urgent: true, lineKey: 'unsafe' });
  }

  /* ----- booking ----- */

  function nextStep(prefix = []) {
    const svc = job.service;
    if (!svc) return ask('service', prefix, 'askService', { car: carWord(job.car) });
    if (!job.car || (!job.car.carId && !job.car.name)) return ask('car', prefix, 'askCar');
    const details = job.details || {};
    if (svc === 'breakdown') {
      if (!job.safety || !job.safety.asked) return ask('safety', prefix, 'askSafety');
      if (!details.jobId) return ask('bd_kind', prefix, 'askBreakdown');
      if (details.jobId === 'bd-tow' && !details.towTo) return ask('tow_to', prefix, 'askTowTo');
    }
    if (svc === 'wash' && !details.when) return ask('when', prefix, 'askWhen');
    if (svc === 'battery') {
      if (!job.car.fuel) return ask('fuel', prefix, 'askFuel');
      if (!details.symptoms) return ask('symptoms', prefix, 'askSymptoms');
    }
    return doQuote(prefix);
  }

  /** "Is someone free?" answered from dispatch's own rules: the nearest free one's minutes, or the truth. */
  async function availabilityLine() {
    st.availSaid = true;
    const r = client.availability ? await client.availability({ jobId }) : { ok: false };
    if (!r || !r.ok) return ln('availUnknown');
    if (!r.pin) return ln('availNoPin');
    if (!r.free) return ln('availNo');
    return ln('availYes', { min: r.etaMin });
  }

  async function doQuote(prefix = []) {
    let r = await client.quote({ opId: op(), jobId, expectedVersion: job.version });
    if (!r.ok && r.error === 'stale_version') {
      await refresh();
      r = await client.quote({ opId: op(), jobId, expectedVersion: job.version });
    }
    if (!r.ok) {
      if (r.reason === 'out_of_area') return goodbye([...prefix, ln('outOfArea')], 'out_of_area');
      return handOver('other', { lineKey: 'wentWrong', prefix });
    }
    job = r.job;
    // Asked earlier ("is someone free now?"): answered before the options.
    if (st.availAsked && !st.availSaid) prefix = [...prefix, await availabilityLine()];
    return readOptionsTurn(prefix);
  }

  function readOptionsTurn(prefix = []) {
    stage = 'pick';
    st.lastAsk = 'options';
    say([...prefix, P.readOptions(lang, job)], { promptId: 'options' });
  }

  function pickNames() {
    return P.joinOr(lang, (job.options || []).map((o) => P.optionName(o)));
  }

  function pickedPayLine(o) {
    return ln('pickedPay', { name: P.optionName(o), price: P.rupees(o.payNowPaise != null ? o.payNowPaise : o.totalPaise) });
  }

  async function choose(i, prefix = []) {
    const o = (job.options || [])[i];
    if (!o) return say([ln('whichOneSorry', { names: pickNames() })]);
    const r = await client.choose({ opId: op(), jobId, optionId: o.id, via: 'voice' });
    if (!r.ok) {
      await refresh();
      if (isPaid(job)) return onPaid([]);
      return handOver('other', { lineKey: 'wentWrong' });
    }
    job = r.job;
    st.unclear = 0;
    st.payUnclear = 0;
    stage = 'pay';
    say([...prefix, pickedPayLine(o)], { promptId: 'picked_pay' });
    if (isPaid(job)) return onPaid([]);
    return null;
  }

  async function showScreen(reason) {
    if (!st.onScreen) {
      const r = await client.showOptions({ opId: op(), jobId, reason });
      if (r.ok && r.job) job = r.job;
      st.onScreen = true;
      sum.set({ screenBackup: reason });
    }
    say([ln('onScreen')], { promptId: 'on_screen' });
  }

  async function pickUnclear() {
    st.unclear += 1;
    const tries = ((job.pick && job.pick.heardTries) || 0) + 1;
    await update({ pick: { ...(job.pick || {}), heardTries: tries } });
    if (st.unclear >= 2 && !st.onScreen) return showScreen('not_understood');
    return say([ln('whichOneSorry', { names: pickNames() })], { promptId: 'which_one' });
  }

  function onPaid(prefix = []) {
    if (stage === 'paid_wait' || stage === 'ended') return;
    st.outcome = 'paid';
    stage = 'paid_wait';
    if (ON_WAY.has(job.state) && job.partner) return assignedInCall([...prefix, ln('booked')]);
    if (!assignWaitMs) return goodbye([...prefix, ln('bookedSearching')], 'booked');
    say([...prefix, ln('booked')], { promptId: 'booked' });
    st.waitTimer = clock.setTimeout(() => {
      st.waitTimer = null;
      serial(() => {
        if (stage !== 'paid_wait' || over) return;
        goodbye([ln('takingLonger')], 'booked');
      });
    }, assignWaitMs);
    return null;
  }

  async function assignedInCall(prefix = []) {
    if (st.waitTimer) clock.clearTimeout(st.waitTimer);
    st.waitTimer = null;
    const p = job.partner;
    const pending = ring.pendingNews(job);
    goodbye([...prefix, ln('assignedEnd', { name: p.firstName, min: p.etaMin })], 'booked');
    if (pending.length) await ring.recordSpoken({ job, reasons: pending, callId });
  }

  async function onPayFailed() {
    st.payFailures += 1;
    const twice = st.payFailures >= 2 || (job.flags || []).some((f) => f.reason === 'payment_failed');
    if (twice) {
      if (jobId && !(job.flags || []).some((f) => f.reason === 'payment_failed')) await client.flag({ opId: op(), jobId, reason: 'payment_failed' });
      return handOver('payment_failed', { lineKey: 'paymentFailedTwice' });
    }
    stage = 'pay_failed';
    st.lastAsk = { key: 'paymentFailed' };
    return say([ln('paymentFailed')], { promptId: 'payment_failed' });
  }

  /* ----- after booking: status, news, cancel ----- */

  function cancelledPartnerName() {
    if (job.state === 'partner_cancelled' && job.partner) return job.partner.firstName;
    const ids = (job.dispatch && job.dispatch.excludedPartnerIds) || [];
    const id = ids[ids.length - 1];
    const p = id && partnersList.find((x) => x.id === id);
    return p ? p.firstName : 'your mechanic';
  }

  const paidAmount = () => P.rupees((job.payment && job.payment.amountPaise) || 0);
  const lateFlag = () => (job.flags || []).some((f) => f.reason === 'late' && !f.resolvedAt);
  const keepTryingLeft = () => ((job.dispatch && job.dispatch.round) || 1) < 3 && st.keepTries < 2;

  function noPartnerLine() {
    return ln(keepTryingLeft() ? 'newsNoPartner' : 'newsNoPartnerLast', { amount: paidAmount() });
  }

  /** The job's news as it is now, in one or two sentences: { out, next, asked }. */
  function statusParts() {
    const s = job.state;
    const p = job.partner;
    if (s === 'no_partner') return { out: [noPartnerLine()], next: 'no_partner_choice', asked: true };
    if (ON_WAY.has(s) && p) {
      if (lateFlag()) return { out: [ln('newsLate', { name: p.firstName, min: p.etaMin })], next: 'late_choice', asked: true };
      return { out: [ln('statusOnWay', { name: p.firstName, min: p.etaMin, clock: clockTime(p.etaAt) })] };
    }
    if (s === 'partner_cancelled') return { out: [ln('newsPartnerCancelled', { name: cancelledPartnerName() })] };
    if (s === 'paid' || s === 'dispatching') return { out: [ln('statusFinding')] };
    const name = p ? p.firstName : 'your mechanic';
    if (s === 'arrived') return { out: [ln('statusArrived', { name })] };
    if (s === 'started') return { out: [ln('statusStarted', { name })] };
    if (s === 'completed') return { out: [ln('statusDone', { amount: paidAmount() })] };
    if (s === 'cancelled' || s === 'refunded') {
      const paid = job.payment && job.payment.amountPaise > 0 && ['paid', 'refunded'].includes(job.payment.status);
      return { out: [paid ? ln('statusCancelledRefund', { amount: paidAmount() }) : ln('statusCancelledFree')] };
    }
    return { out: [] };
  }

  /** Lines for news not yet heard (a ring, or news during a call): { out, next, asked }. */
  function newsParts(reasons) {
    const r = new Set(reasons);
    const out = [];
    let next = 'status';
    let asked = false;
    const s = job.state;
    const p = job.partner;
    const onWay = ON_WAY.has(s) && p;
    if (r.has('partner_cancelled')) {
      const name = cancelledPartnerName();
      if (onWay) {
        out.push(ln('newsPartnerCancelledShort', { name }));
        if (!lateFlag()) out.push(ln('newsAssignedAfterCancel', { name: p.firstName, min: p.etaMin }));
        r.delete('assigned');
      } else if (s === 'no_partner') out.push(ln('newsPartnerCancelledShort', { name }));
      else out.push(ln('newsPartnerCancelled', { name }));
    }
    if (s === 'no_partner') {
      out.push(noPartnerLine());
      next = 'no_partner_choice';
      asked = true;
    }
    if (onWay && (r.has('late') || (r.has('assigned') && lateFlag()))) {
      out.push(ln('newsLate', { name: p.firstName, min: p.etaMin }));
      next = 'late_choice';
      asked = true;
      r.delete('assigned');
    }
    if (onWay && r.has('assigned')) out.push(ln('newsAssigned', { name: p.firstName, min: p.etaMin }));
    if (!out.length) return statusParts();
    return { out, next, asked };
  }

  async function openAfterBooking(reasons, ringUsed) {
    const { out, next, asked } = reasons ? newsParts(reasons) : statusParts();
    stage = next || 'status';
    st.newsGiven = true;
    st.lastAsk = { key: 'howHelp' };
    say([ln('greet'), ...out, asked ? null : ln('howHelp')], { promptId: reasons ? 'ring_open' : 'status_open' });
    // News this opening covered that no ring carried yet: it was said in this call.
    const pending = ring.pendingNews(job).filter((x) => !(ringUsed && (ringUsed.reasons || []).includes(x)));
    if (pending.length) {
      const j = await ring.recordSpoken({ job, reasons: pending, callId });
      if (j) job = j;
    }
  }

  function startCancel() {
    const s = job.state;
    const service = P.serviceWord(lang, job.service);
    st.cancelReason = lateFlag() ? 'late' : s === 'no_partner' ? 'no_partner' : s === 'partner_cancelled' ? 'partner_cancelled' : 'changed_mind';
    if (s === 'draft' || s === 'quoted') return ask('confirm_cancel', [], 'cancelConfirmFree', { service });
    if (s === 'paid' || s === 'dispatching' || s === 'no_partner') return ask('confirm_cancel', [], 'cancelConfirmPaid', { service, amount: paidAmount() });
    if (ON_WAY.has(s) || s === 'partner_cancelled') {
      const name = job.partner ? job.partner.firstName : cancelledPartnerName();
      if (s === 'partner_cancelled') return ask('confirm_cancel', [], 'cancelConfirmPaid', { service, amount: paidAmount() });
      return ask('confirm_cancel', [], 'cancelConfirmAssigned', { name, service, amount: paidAmount() });
    }
    if (s === 'arrived' || s === 'started') return handOver('cancel_after_arrival', { lineKey: 'cancelWithYou', params: { name: job.partner ? job.partner.firstName : 'your mechanic' } });
    if (s === 'completed') return handOver('other', { lineKey: 'completedProblem' });
    stage = 'anything_else';
    return say([...statusParts().out, ln('anythingElse')]);
  }

  async function doCancel() {
    const wasPaid = isPaid(job) && job.payment && job.payment.status === 'paid';
    const r = await client.cancel({ opId: op(), jobId, reason: st.cancelReason, by: 'customer', via: 'voice' });
    if (!r.ok) {
      await refresh();
      if (job.state === 'arrived' || job.state === 'started') return handOver('cancel_after_arrival', { lineKey: 'cancelWithYou', params: { name: job.partner ? job.partner.firstName : 'your mechanic' } });
      return handOver('other', { lineKey: 'wentWrong' });
    }
    const amount = paidAmount();
    job = r.job;
    st.outcome = 'cancelled';
    return goodbye([wasPaid ? ln('cancelledRefund', { amount }) : ln('cancelledFree')], 'cancelled');
  }

  async function doKeepTrying() {
    const r = await client.keepTrying({ opId: op(), jobId });
    if (!r.ok) {
      st.keepTries = 2;
      stage = 'no_partner_choice';
      return say([ln('newsNoPartnerLast', { amount: paidAmount() })]);
    }
    st.keepTries += 1;
    job = r.job || job;
    st.outcome = 'keep_trying';
    return goodbye([ln('keepTrying')], 'keep_trying');
  }

  function howLong() {
    const s = job.state;
    const p = job.partner;
    if (ON_WAY.has(s) && p) return say([ln('statusOnWay', { name: p.firstName, min: p.etaMin, clock: clockTime(p.etaAt) })]);
    if (s === 'no_partner') {
      stage = 'no_partner_choice';
      return say([noPartnerLine()]);
    }
    return say([...statusParts().out]);
  }

  function refundStatus() {
    const s = job.state;
    if (s === 'cancelled' || s === 'refunded') {
      const paid = job.payment && job.payment.amountPaise > 0 && ['paid', 'refunded'].includes(job.payment.status);
      stage = 'anything_else';
      return say([paid ? ln('refundSent', { amount: paidAmount() }) : ln('statusCancelledFree'), ln('anythingElse')]);
    }
    return ask('refund_cancel_q', [], 'refundNone');
  }

  /* ----- one caller turn ----- */

  function optionsInfo() {
    return (job && job.options ? job.options : []).map((o) => ({ name: P.optionName(o), brand: o.brand, warrantyYears: o.warrantyYears, totalPaise: o.totalPaise, payNowPaise: o.payNowPaise }));
  }

  async function understand(text) {
    const options = ['pick', 'pay'].includes(stage) ? (job && job.options) || [] : [];
    const u = readRules(text, { stage, options });
    const hit = intentFor(u, stage, { options, jobState: job && job.state });
    if (hit) return { ...hit, u, lane: 'rules' };
    if (!read) return { intent: 'unclear', u, lane: null };
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    let timedOut = false;
    const question = st.lastAsk && st.lastAsk.key ? P.line('en', st.lastAsk.key, st.lastAsk.params || {}).text : st.lastAsk === 'options' ? 'Which option?' : null;
    const out = await Promise.race([
      Promise.resolve()
        .then(() => read.read({ text, lang, stage: STAGE_OF[stage] || 'other', question, options: optionsInfo() }, { signal: ac ? ac.signal : undefined, onUsage }))
        .catch(() => null),
      new Promise((resolve) => {
        timer = clock.setTimeout(() => {
          timedOut = true;
          if (ac) ac.abort();
          resolve(null);
        }, modelTimeoutMs);
      }),
    ]);
    clock.clearTimeout(timer);
    if (timedOut) {
      sum.count('claudeTimeouts');
      st.fallbackNext = true;
    }
    if (!out || out.intent === 'unclear') return { intent: 'unclear', u, lane: null, en: out ? out.en : null, timedOut };
    const r = { intent: out.intent, u, lane: 'claude', en: out.en };
    if (out.intent === 'pick') r.optionIndex = out.option - 1;
    if (out.intent === 'breakdown_kind') r.kind = out.kind;
    if (out.intent === 'service_breakdown' && stage === 'bd_kind') return { ...r, intent: 'unclear', lane: null };
    return r;
  }

  /** A car the rules don't know: Claude names it and gives its size. Asked once per call, so up to 4 s. */
  async function carFromClaude(text) {
    if (!read || typeof read.carSize !== 'function') return null;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    const out = await Promise.race([
      Promise.resolve()
        .then(() => read.carSize(text, { signal: ac ? ac.signal : undefined, onUsage }))
        .catch(() => null),
      new Promise((resolve) => {
        timer = clock.setTimeout(() => {
          sum.count('claudeTimeouts');
          if (ac) ac.abort();
          resolve(null);
        }, Math.max(modelTimeoutMs, 4000));
      }),
    ]);
    clock.clearTimeout(timer);
    if (!out || !['hatchback', 'sedan', 'suv'].includes(out.segment)) return null;
    return { name: out.name || String(text).slice(0, 60), segment: out.segment };
  }

  async function handleTurn(text) {
    st.lastCaller = text;
    const sumStage = STAGE_OF[stage] || 'other';
    const t = await understand(text);
    const o = t.intent === 'pick' && job && job.options ? job.options[t.optionIndex] : null;
    const gloss = t.intent === 'pick' ? GLOSS.pick(o) : typeof GLOSS[t.intent] === 'string' ? GLOSS[t.intent] : t.lane ? `(${String(t.intent).replace(/_/g, ' ')})` : null;
    sum.caller(text, { lane: t.lane, en: t.en || null, stage: sumStage, gloss });
    if (over || holding) return;
    if (t.intent === 'unsafe') return unsafeFlow(text);
    if (t.intent === 'person') return handOver('asked');
    if (t.intent === 'repeat') sum.count('sayAgain');
    if (BEFORE_PAY.has(stage) && (t.intent === 'availability' || (t.u && t.u.available))) st.availAsked = true;
    // Asked while CarFix still needs a fact: say it will check, ask again; the options turn answers it.
    if (t.intent === 'availability' && ['service', 'safety', 'bd_kind', 'fuel', 'car', 'tow_to', 'symptoms'].includes(stage)) {
      const key = { service: 'askService', safety: 'askSafety', bd_kind: 'askBreakdown', fuel: 'askFuel', car: 'askCar', tow_to: 'askTowTo', symptoms: 'askSymptoms' }[stage];
      return ask(stage, [ln('availCheckFirst')], key, stage === 'service' ? { car: carWord(job.car) } : undefined);
    }

    switch (stage) {
      case 'service': {
        if (t.intent.startsWith('service_') && t.intent !== 'service_other') {
          const service = t.intent.slice('service_'.length);
          await update({ service });
          job.service = job.service || service;
          sum.set({ service: job.service });
          if (service === 'breakdown' && t.u.bdKind && job.safety && job.safety.asked) {
            await update({ details: { ...(job.details || {}), jobId: BD_JOB[t.u.bdKind], what: text.slice(0, 200) } });
          }
          return nextStep();
        }
        if (t.intent === 'other_service') return ask('offer_person', [], 'outOfScope');
        if (t.intent === 'bye') return goodbye();
        if (t.intent === 'repeat') return ask('service', [], 'askService', { car: carWord(job.car) });
        return ask('service', [ln('sayAgainPlease')], 'askService', { car: carWord(job.car) });
      }
      case 'safety':
        if (t.intent === 'yes') {
          await update({ safety: { asked: true, safe: true } });
          if (t.u.bdKind && !(job.details && job.details.jobId)) await update({ details: { ...(job.details || {}), jobId: BD_JOB[t.u.bdKind], what: text.slice(0, 200) } });
          return nextStep();
        }
        if (t.intent === 'no') return unsafeFlow(text);
        return ask('safety', t.intent === 'repeat' ? [] : [ln('sayAgainPlease')], 'askSafety');
      case 'bd_kind':
        if (t.intent === 'breakdown_kind' && BD_JOB[t.kind]) {
          await update({ details: { ...(job.details || {}), jobId: BD_JOB[t.kind], what: text.slice(0, 200) } });
          return nextStep();
        }
        if (t.intent === 'repeat') return ask('bd_kind', [], 'askBreakdown');
        st.kindTries += 1;
        if (st.kindTries >= 2) {
          await update({ details: { ...(job.details || {}), jobId: 'bd-check', what: text.slice(0, 200) } });
          return nextStep();
        }
        return ask('bd_kind', [ln('sayAgainPlease')], 'askBreakdown');
      case 'car': {
        if (t.intent === 'repeat') return ask('car', [], 'askCar');
        // The caller names the car; its size (for the price) comes from the rules' list, else from Claude.
        const car = t.u.car && t.u.car.segment ? { name: t.u.car.name, segment: t.u.car.segment } : await carFromClaude(text);
        if (!car) {
          st.carTries += 1;
          if (st.carTries >= 2) return handOver('other', { lineKey: 'carUnknown' });
          return ask('car', [], 'askCarAgain');
        }
        st.carTries = 0;
        await update({ car });
        if (job.state === 'quoted') return doQuote();
        return nextStep();
      }
      case 'tow_to':
        if (t.intent === 'repeat') return ask('tow_to', [], 'askTowTo');
        await update({ details: { ...(job.details || {}), towTo: text.slice(0, 200) } });
        return nextStep();
      case 'when':
        if (t.intent === 'repeat') return ask('when', [], 'askWhen');
        // "Is someone free right now?" is also an answer: now. The options turn says who's free.
        await update({ details: { ...(job.details || {}), when: t.u.now || t.intent === 'availability' ? 'now' : text.slice(0, 60) } });
        return nextStep();
      case 'fuel':
        if (t.intent === 'fuel' || t.u.fuel) {
          await update({ car: { ...(job.car || {}), fuel: t.u.fuel } });
          return nextStep();
        }
        return ask('fuel', t.intent === 'repeat' ? [] : [ln('sayAgainPlease')], 'askFuel');
      case 'symptoms':
        if (t.intent === 'repeat') return ask('symptoms', [], 'askSymptoms');
        await update({ details: { ...(job.details || {}), symptoms: text.slice(0, 200) } });
        return nextStep();
      case 'pick':
      case 'pay':
        return onPickTurn(t);
      case 'pay_failed':
        if (t.intent === 'yes') {
          stage = 'pay';
          return say([ln('payAgain')]);
        }
        if (t.intent === 'no') return goodbye([ln('noProblem')]);
        if (t.intent === 'cancel') return startCancel();
        return say([ln('paymentFailed')]);
      case 'paid_wait':
        if (t.intent === 'cancel') return startCancel();
        if (t.intent === 'how_long' || t.intent === 'availability') return say([ln('statusFinding')]);
        return listening();
      case 'confirm_cancel':
        if (t.intent === 'yes') return doCancel();
        if (t.intent === 'no') {
          stage = 'anything_else';
          return say([ln('cancelKept'), ln('anythingElse')]);
        }
        return startCancel();
      case 'offer_person':
        if (t.intent === 'yes') return handOver(job && job.state === 'draft' && !job.service ? 'out_of_scope' : st.offerReason || 'asked');
        if (t.intent === 'no' || t.intent === 'bye') return goodbye();
        return ask('offer_person', [], st.lastAsk && st.lastAsk.key ? st.lastAsk.key : 'offerPerson', st.lastAsk && st.lastAsk.params);
      case 'refund_cancel_q':
        if (t.intent === 'yes' || t.intent === 'cancel') return startCancel();
        if (t.intent === 'no') {
          stage = 'anything_else';
          return say([ln('anythingElse')]);
        }
        return ask('refund_cancel_q', [], 'refundNone');
      case 'no_partner_choice':
        if (t.intent === 'keep_trying') {
          if (!keepTryingLeft()) return say([ln('newsNoPartnerLast', { amount: paidAmount() })]);
          return doKeepTrying();
        }
        if (t.intent === 'cancel' || t.intent === 'refund') {
          st.cancelReason = 'no_partner';
          return doCancel(); // the question already named the amount
        }
        return say([noPartnerLine()]);
      case 'late_choice':
        if (t.intent === 'cancel' || t.intent === 'refund') return startCancel();
        if (t.intent === 'wait' || t.intent === 'no') {
          stage = 'anything_else';
          return say([ln('waitOk', { name: job.partner ? job.partner.firstName : 'your mechanic' }), ln('anythingElse')]);
        }
        if (t.intent === 'how_long') return howLong();
        return say([ln('newsLate', { name: job.partner ? job.partner.firstName : 'your mechanic', min: job.partner ? job.partner.etaMin : '' })]);
      default:
        return onStatusTurn(t);
    }
  }

  async function onPickTurn(t) {
    if (t.intent !== 'unclear') st.payUnclear = 0;
    switch (t.intent) {
      case 'pick':
        // "Deep clean, is someone free now?": both answered, who's free first.
        return choose(t.optionIndex, t.u && t.u.available ? [await availabilityLine()] : []);
      case 'availability': {
        const answer = await availabilityLine();
        if (stage === 'pay' && job.chosenOptionId) return say([answer, ln('payWhenReady')]);
        return say([answer, ln('whichOne')]);
      }
      case 'price': {
        // "How much?": at Pay, the chosen one's price again; before that, every option with its price.
        const chosen = job.chosenOptionId && (job.options || []).find((o) => o.id === job.chosenOptionId);
        if (stage === 'pay' && chosen) {
          return say([ln('priceChosen', { name: P.optionName(chosen), price: P.rupees(chosen.payNowPaise != null ? chosen.payNowPaise : chosen.totalPaise) })]);
        }
        return readOptionsTurn();
      }
      case 'yes':
        if ((job.options || []).length === 1) return choose(0);
        return pickUnclear();
      case 'no':
        if ((job.options || []).length === 1) {
          stage = 'anything_else';
          return say([ln('noProblem'), ln('anythingElse')]);
        }
        return pickUnclear();
      case 'repeat':
        return readOptionsTurn();
      case 'show_screen':
        return showScreen('asked');
      case 'cancel':
        return startCancel();
      case 'too_expensive': {
        const cheapest = [...(job.options || [])].sort((a, b) => amountOf(a) - amountOf(b))[0];
        return say([ln('noDiscount', { name: P.optionName(cheapest), price: P.optionPrice(cheapest) })]);
      }
      case 'wrong_location':
        return say([ln('locationAgain')]);
      case 'not_my_car':
        return ask('car', [], 'askCar');
      case 'ack':
        return listening();
      default:
        if (stage === 'pay' && job.chosenOptionId) {
          // Not the Pay line again word for word: say so, then offer a person.
          st.payUnclear += 1;
          return say([ln(st.payUnclear >= 2 ? 'payUnclearAgain' : 'payUnclear')]);
        }
        return pickUnclear();
    }
  }

  function onStatusTurn(t) {
    if (t.intent !== 'unclear') st.statusUnclear = 0;
    switch (t.intent) {
      case 'how_long':
      case 'availability': // after paying, "is someone free?" is "where's my mechanic?"
        return howLong();
      case 'cancel':
        return startCancel();
      case 'refund':
        return refundStatus();
      case 'call_mechanic':
        st.offerReason = 'asked';
        return ask('offer_person', [], 'callMechanic', { name: job.partner ? job.partner.firstName : 'your mechanic' });
      case 'keep_trying':
        if (job.state === 'no_partner') return doKeepTrying();
        return say([...statusParts().out]);
      case 'repeat':
        return say([...statusParts().out, ln('howHelp')]);
      case 'bye':
      case 'no':
        return goodbye();
      case 'yes':
        stage = 'status';
        return say([ln('howHelp')]);
      default:
        st.statusUnclear += 1;
        if (st.statusUnclear >= 2) {
          st.offerReason = 'not_understood';
          return ask('offer_person', [], 'offerPerson');
        }
        return say([ln('notUnderstood')]);
    }
  }

  /* ----- the job changing while the call is open ----- */

  async function onJobUpdated(j) {
    if (over || !j) return;
    if (job && j.version != null && job.version != null && j.version < job.version) return;
    const prev = job;
    job = j;
    if (holding || !prev) return;
    const picking = ['pick', 'pay', 'pay_failed'].includes(stage);
    if (picking) {
      // A tap on the screen: the first pick wins, and the call moves on to payment.
      if (j.chosenOptionId && j.chosenOptionId !== prev.chosenOptionId && (!j.pick || j.pick.via !== 'voice') && !isPaid(j)) {
        const o = (j.options || []).find((x) => x.id === j.chosenOptionId);
        sum.screen(`Tapped: ${o ? o.title : j.chosenOptionId}`);
        st.unclear = 0;
        stage = 'pay';
        return say([pickedPayLine(o)], { promptId: 'picked_pay' });
      }
      if (isPaid(j)) return onPaid([]);
      const failedNow = j.payment && j.payment.status === 'failed';
      const newFailure =
        failedNow &&
        (!prev.payment || prev.payment.status !== 'failed' || (j.flags || []).length > (prev.flags || []).length || (j.payment.ref && j.payment.ref !== prev.payment.ref));
      if (newFailure) return onPayFailed();
      return null;
    }
    if (stage === 'ended' || stage === 'start') return null;
    const pending = ring.pendingNews(j);
    if (!pending.length) return null;
    if (stage === 'paid_wait') {
      if (pending.includes('assigned') && ON_WAY.has(j.state) && j.partner && !pending.includes('late')) return assignedInCall();
      if (st.waitTimer) clock.clearTimeout(st.waitTimer);
      st.waitTimer = null;
    }
    // News while the call is open: said here, at once, and recorded as spoken in this call.
    const { out, next, asked } = newsParts(pending);
    stage = next || 'status';
    st.newsGiven = true;
    say([...out, asked ? null : ln('anythingElse')], { promptId: 'news' });
    if (!asked) stage = 'anything_else';
    const after = await ring.recordSpoken({ job, reasons: pending, callId });
    if (after && after.version >= job.version) job = after;
    return null;
  }

  function onEvent(e) {
    if (!e || e.type !== 'job.updated' || over) return;
    const j = e.data && e.data.job;
    if (!j || (j.id !== jobId && e.jobId !== jobId)) return;
    serial(() => onJobUpdated(j));
  }

  /* ----- the conductor interface ----- */

  return {
    async start() {
      emit({ type: 'event', name: 'call.started', data: { callId, direction: 'inbound', mode: 'ondemand', jobId } });
      if (jobId) {
        ring.register(jobId, callId);
        events.on(onEvent);
      }
      return serial(async () => {
        job = jobId ? await client.getJob(jobId) : null;
        if (!job) return handOver('other', { lineKey: 'noBooking' });
        await client.addCall({ jobId, callId });
        sum.set({ service: job.service || null });
        const answered = ring.takeAnsweredRing(job, { now: clock.now() });
        const ringing = (job.rings || []).find((r) => r.state === 'ringing');
        if (answered || ringing) {
          const used = answered || ringing;
          kind = 'ring';
          if (!answered && ringing) {
            const r = await client.endRing({ opId: op(), jobId, ringId: ringing.id, state: 'spoken_in_call', callId });
            if (r.ok && r.job) job = r.job;
          }
          const reasons = [...new Set([...(used.reasons || []), ...ring.pendingNews(job)])];
          sum.set({ kind: 'ring', ringReasons: reasons });
          return openAfterBooking(reasons, used);
        }
        if (job.state === 'draft' || job.state === 'quoted') {
          kind = 'booking';
          sum.set({ kind: 'booking' });
          const greet = ln('greet');
          if (job.state === 'quoted' && (job.options || []).length) {
            if (job.chosenOptionId) {
              const o = job.options.find((x) => x.id === job.chosenOptionId);
              stage = 'pay';
              return say([greet, pickedPayLine(o)]);
            }
            return readOptionsTurn([greet]);
          }
          const prefix = [greet];
          if (job.service && job.service !== 'breakdown' && carWord(job.car)) prefix.push(ln('forCar', { car: carWord(job.car) }));
          return nextStep(prefix);
        }
        kind = 'status';
        sum.set({ kind: 'status' });
        return openAfterBooking(null, null);
      });
    },

    onPartial() {},

    async onFinal({ text }) {
      if (over) return null;
      const said = String(text || '').trim();
      if (!said) return null;
      if (holding) {
        sum.caller(said, { lane: 'rules', stage: 'other', gloss: '(while waiting for a person)' });
        return null;
      }
      st.turnStartedAt = clock.now();
      st.pickSilences = 0;
      emit({ type: 'state', value: 'processing' });
      const fill = startFill();
      return serial(async () => {
        try {
          return await handleTurn(said);
        } finally {
          // No reply this turn (or it was not a say): a filler left hanging gives the floor back.
          if (fill && st.fill === fill) {
            const f = stopFill();
            if (f && speaking && speaking.filler && speaking.genId === f.genId) {
              speaking = null;
              listening();
            }
          }
        }
      });
    },

    onPlayback({ genId: played, clauseId, state }) {
      if (!speaking || played !== speaking.genId) return;
      if (state === 'interrupted' || (state === 'ended' && clauseId === speaking.lastClauseId)) {
        speaking = null;
        listening();
      }
    },

    onSilence(level) {
      if (over || holding) return null;
      return serial(() => {
        if (over || holding || stage === 'paid_wait' || stage === 'start') return null;
        sum.count('silences');
        if (stage === 'pick' && !(job && job.chosenOptionId)) {
          st.pickSilences += 1;
          if (st.pickSilences >= 2 && !st.onScreen) return showScreen('silence');
          if (level >= 3) return goodbye([ln('silenceEnd')], 'silence');
          if (st.pickSilences >= 2) return say([ln('stillHere')]);
          return say([ln('areYouThere'), ln('whichOneSorry', { names: pickNames() })]);
        }
        if (level >= 3) return goodbye([ln('silenceEnd')], 'silence');
        if (level === 2) return say([ln('stillHere')]);
        const again = st.lastAsk && st.lastAsk.key ? ln(st.lastAsk.key, st.lastAsk.params || {}) : null;
        return say([ln('areYouThere'), again]);
      });
    },

    onQueue(evt) {
      if (over) return;
      const VP = require('../voice/prompts');
      const compose = (parts) => {
        try {
          const l = VP.compose(lang, parts);
          return { text: l.clauses.map((c) => c.text).join(' '), en: VP.compose('en', parts).clauses.map((c) => c.text).join(' ') };
        } catch {
          return null;
        }
      };
      if (evt.type === 'waiting') {
        const l = compose([['still_waiting_next']]);
        if (l) say([l], { promptId: 'hold_waiting' });
      } else if (evt.type === 'callback_offer') {
        holding = false;
        const known = Boolean(session.phone || (job && job.customer && job.customer.phone));
        emit({ type: 'handoff_cancel', reason: known ? 'callback' : 'no_desk' });
        const l = compose(known ? [[evt.reason === 'timeout' ? 'callback_later_busy' : 'callback_later'], ['goodbye']] : [['no_desk_sorry'], ['goodbye']]);
        if (l) say([l], { promptId: 'callback' });
        endCall(known ? 'callback' : 'no_desk');
      } else if (evt.type === 'connected') {
        const l = compose([['connected']]);
        if (l) say([l], { promptId: 'connected' });
      } else if (evt.type === 'desk_ended') {
        holding = false;
        stage = 'anything_else';
        say([ln('anythingElse')]);
      }
    },

    /** Speech to text failed (session.js): while picking, the options go on the screen too. */
    onSttFailure({ fatal = false } = {}) {
      sum.count('sttFailures');
      if (fatal) sum.set({ browserSpeech: true });
      return serial(() => {
        if (!over && !holding && stage === 'pick' && !st.onScreen && !(job && job.chosenOptionId)) return showScreen('weak_connection');
        return null;
      });
    },

    /** A turn's timing from the voice session (call.timing): the first-word delay. */
    onTiming(data) {
      sum.timing(data);
    },

    /** Paid speech used on the call (session.js, just before end): { listenSec, spoken: { ttsModel: chars } }. */
    onUsage(data) {
      sum.usage(data);
    },

    pause() {},

    resume() {
      sum.count('reconnects');
      return serial(() => {
        if (over || holding) return null;
        if (stage === 'pick' && !st.onScreen && !(job && job.chosenOptionId)) return showScreen('weak_connection');
        const again = st.lastAsk && st.lastAsk.key ? ln(st.lastAsk.key, st.lastAsk.params || {}) : null;
        return say([ln('cutOff'), again]);
      });
    },

    async end(reason) {
      if (finished) return finished;
      await chain;
      return finish(reason || 'hangup');
    },

    inspect() {
      return { kind, stage, jobId, state: job ? job.state : null, onScreen: st.onScreen, outcome: st.outcome, over };
    },

    /** Tests: the summary as it stands, and the promise of the published one. */
    get summary() {
      return sum.data;
    },
    get finished() {
      return finished;
    },
  };
}

/** session.js calls this with the same options as any conductor. */
const createConductor = (opts) => createAgent(opts);

module.exports = { createConductor, createAgent, readRules, intentFor, pickIndex, clockTime };
