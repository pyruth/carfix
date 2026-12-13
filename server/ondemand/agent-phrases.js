'use strict';

/**
 * Everything the on-demand agent says (contracts/ondemand.md sections 3 and 9).
 *
 *   line(lang, key, params)   -> { text, en }   the line in the caller's language, and in English
 *                                              (the English goes under it in the call summary)
 *   rupees(paise)             -> "₹4,400"
 *   optionName(option)        the spoken name of an option: a package or job name, or a brand
 *   readOptions(lang, job)    -> { text, en }   every option in one turn (section 3)
 *
 * Rules for these lines:
 *   - Every line is in en and hi; the main lines are also in kn, ta and te. A line
 *     missing in a language falls back to English rather than to nothing.
 *   - Brand and package names stay in English in every language (Livguard, Exide,
 *     Amaron, Foam wash, Inside and outside, Deep clean, Jump start, ...).
 *   - Every amount is spoken from paise given by the app. Nothing here makes up a price.
 *   - Bad news: sorry first, then the fact, then a choice, then what happens next.
 *     Never blame the partner, no exclamation marks, the partner's name and never he or she.
 *   - Hindi lines avoid first-person verbs that carry a gender ("कर रही हूँ"): they use
 *     the passive ("आपको जोड़ा जा रहा है") or "we".
 */

const services = require('../data/services.json');

const LANGS = ['en', 'hi', 'kn', 'ta', 'te'];

/** ₹ with Indian digit grouping: 129900 paise -> "₹1,299". */
function rupees(paise) {
  const n = Math.round(Number(paise || 0) / 100);
  return `₹${n.toLocaleString('en-IN')}`;
}

const OR = { en: 'or', hi: 'या', kn: 'ಅಥವಾ', ta: 'அல்லது', te: 'లేదా' };

/** "A, B or C" in the caller's language. */
function joinOr(lang, items) {
  const or = OR[lang] || OR.en;
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} ${or} ${items[items.length - 1]}`;
}

const WASH_NAMES = { 'wash-foam': 'Foam wash', 'wash-full': 'Inside and outside', 'wash-deep': 'Deep clean' };
const BREAKDOWN_NAMES = {
  'bd-jump': 'Jump start',
  'bd-flat': 'Fitting your spare',
  'bd-lock': 'Opening your locked car',
  'bd-fuel': 'Fuel delivery',
  'bd-tow': 'Towing',
  'bd-check': 'A mechanic checking it on the spot',
};

/** The spoken name of an option: package or job name, or the battery brand. Never translated. */
function optionName(o) {
  if (!o) return '';
  if (o.brand) return o.brand;
  return WASH_NAMES[o.id] || BREAKDOWN_NAMES[o.id] || String(o.title || '').replace(/\s*\+\s*/g, ' and ');
}

/** Package minutes, from services.json (the option's own note as a fallback). */
function optionMinutes(o) {
  const pkg = services.services.wash.packages.find((p) => p.id === o.id);
  if (pkg) return pkg.minutes;
  const m = /(\d+)\s*min/i.exec(o.note || '');
  return m ? Number(m[1]) : null;
}

const DURATION = {
  en: (m) => (m === 60 ? 'about an hour' : m === 90 ? 'an hour and a half' : m === 120 ? 'about two hours' : m === 150 ? 'two and a half hours' : `about ${m} minutes`),
  hi: (m) => (m === 60 ? 'लगभग एक घंटा' : m === 90 ? 'डेढ़ घंटा' : m === 120 ? 'लगभग दो घंटे' : m === 150 ? 'ढाई घंटे' : `लगभग ${m} मिनट`),
  kn: (m) => (m === 60 ? 'ಸುಮಾರು ಒಂದು ಗಂಟೆ' : m === 90 ? 'ಒಂದೂವರೆ ಗಂಟೆ' : m === 120 ? 'ಸುಮಾರು ಎರಡು ಗಂಟೆ' : m === 150 ? 'ಎರಡೂವರೆ ಗಂಟೆ' : `ಸುಮಾರು ${m} ನಿಮಿಷ`),
  ta: (m) => (m === 60 ? 'சுமார் ஒரு மணி நேரம்' : m === 90 ? 'ஒன்றரை மணி நேரம்' : m === 120 ? 'சுமார் இரண்டு மணி நேரம்' : m === 150 ? 'இரண்டரை மணி நேரம்' : `சுமார் ${m} நிமிடம்`),
  te: (m) => (m === 60 ? 'సుమారు ఒక గంట' : m === 90 ? 'గంటన్నర' : m === 120 ? 'సుమారు రెండు గంటలు' : m === 150 ? 'రెండున్నర గంటలు' : `సుమారు ${m} నిమిషాలు`),
};

const SERVICE_WORD = {
  en: { wash: 'wash', breakdown: 'breakdown help', battery: 'battery' },
  hi: { wash: 'वॉश', breakdown: 'ब्रेकडाउन सर्विस', battery: 'बैटरी' },
  kn: { wash: 'ವಾಶ್', breakdown: 'ಬ್ರೇಕ್‌ಡೌನ್ ಸರ್ವಿಸ್', battery: 'ಬ್ಯಾಟರಿ' },
  ta: { wash: 'வாஷ்', breakdown: 'பிரேக்டவுன் சர்வீஸ்', battery: 'பேட்டரி' },
  te: { wash: 'వాష్', breakdown: 'బ్రేక్‌డౌన్ సర్వీస్', battery: 'బ్యాటరీ' },
};
const serviceWord = (lang, s) => (SERVICE_WORD[lang] || SERVICE_WORD.en)[s] || (SERVICE_WORD[lang] || SERVICE_WORD.en).wash;

/* ---------- the lines ---------- */

// Each entry: { en, hi, kn?, ta?, te? }; a value is a string or (params) => string.
const L = {
  greet: {
    en: 'Hello, this is CarFix.',
    hi: 'नमस्ते, यह CarFix है।',
    kn: 'ನಮಸ್ಕಾರ, ಇದು CarFix.',
    ta: 'வணக்கம், இது CarFix.',
    te: 'నమస్కారం, ఇది CarFix.',
  },
  askService: {
    en: (p) => `${p.car ? `For your ${p.car}, do` : 'Do'} you need a car wash, breakdown help, or a new battery?`,
    hi: (p) => `${p.car ? `आपकी ${p.car} के लिए, ` : ''}कार वॉश चाहिए, ब्रेकडाउन में मदद, या नई बैटरी?`,
    kn: (p) => `${p.car ? `ನಿಮ್ಮ ${p.car}ಗೆ ` : ''}ಕಾರ್ ವಾಶ್ ಬೇಕಾ, ಬ್ರೇಕ್‌ಡೌನ್ ಸಹಾಯ ಬೇಕಾ, ಅಥವಾ ಹೊಸ ಬ್ಯಾಟರಿ ಬೇಕಾ?`,
    ta: (p) => `${p.car ? `உங்க ${p.car}க்கு ` : ''}கார் வாஷ் வேணுமா, பிரேக்டவுன் உதவி வேணுமா, இல்ல புது பேட்டரி வேணுமா?`,
    te: (p) => `${p.car ? `మీ ${p.car}కి ` : ''}కార్ వాష్ కావాలా, బ్రేక్‌డౌన్ సహాయం కావాలా, లేక కొత్త బ్యాటరీ కావాలా?`,
  },
  forCar: {
    en: (p) => `This is for your ${p.car}.`,
    hi: (p) => `यह आपकी ${p.car} के लिए है।`,
    kn: (p) => `ಇದು ನಿಮ್ಮ ${p.car}ಗೆ.`,
    ta: (p) => `இது உங்க ${p.car}க்கு.`,
    te: (p) => `ఇది మీ ${p.car} కోసం.`,
  },
  askCar: {
    en: 'Which car is it?',
    hi: 'कौन सी गाड़ी है?',
    kn: 'ಯಾವ ಕಾರು?',
    ta: 'எந்த கார்?',
    te: 'ఏ కారు?',
  },
  askCarAgain: {
    en: "Sorry, I didn't get the car's name. Which car is it? For example Swift, City or Creta.",
    hi: 'माफ़ कीजिए, गाड़ी का नाम समझ नहीं आया। कौन सी गाड़ी है? जैसे Swift, City या Creta।',
    kn: 'ಕ್ಷಮಿಸಿ, ಕಾರಿನ ಹೆಸರು ಅರ್ಥ ಆಗಲಿಲ್ಲ. ಯಾವ ಕಾರು? ಉದಾಹರಣೆಗೆ Swift, City ಅಥವಾ Creta.',
    ta: 'மன்னிக்கவும், காரோட பேர் புரியலை. எந்த கார்? உதாரணமா Swift, City, இல்ல Creta.',
    te: 'క్షమించండి, కారు పేరు అర్థం కాలేదు. ఏ కారు? ఉదాహరణకు Swift, City లేదా Creta.',
  },
  carUnknown: {
    en: "Sorry, I couldn't catch the car's name. Let me connect you to someone from our team who can help.",
    hi: 'माफ़ कीजिए, गाड़ी का नाम समझ नहीं आया। आपको हमारी टीम के किसी व्यक्ति से जोड़ा जा रहा है, वो मदद करेंगे।',
    kn: 'ಕ್ಷಮಿಸಿ, ಕಾರಿನ ಹೆಸರು ಅರ್ಥ ಆಗಲಿಲ್ಲ. ನಮ್ಮ ತಂಡದವರಿಗೆ ಕನೆಕ್ಟ್ ಮಾಡುತ್ತಿದ್ದೇನೆ, ಅವರು ಸಹಾಯ ಮಾಡುತ್ತಾರೆ.',
    ta: 'மன்னிக்கவும், காரோட பேர் புரியலை. எங்க குழுவில் ஒருவரிடம் இணைக்கிறேன், அவங்க உதவுவாங்க.',
    te: 'క్షమించండి, కారు పేరు అర్థం కాలేదు. మా టీమ్‌లో ఒకరికి కలుపుతున్నాను, వారు సహాయం చేస్తారు.',
  },
  askSafety: {
    en: 'First, are you somewhere safe, away from traffic?',
    hi: 'पहले बताइए, क्या आप किसी सुरक्षित जगह पर हैं, ट्रैफ़िक से दूर?',
    kn: 'ಮೊದಲು ಹೇಳಿ, ನೀವು ಟ್ರಾಫಿಕ್‌ನಿಂದ ದೂರ, ಸುರಕ್ಷಿತ ಜಾಗದಲ್ಲಿ ಇದ್ದೀರಾ?',
    ta: 'முதல்ல, நீங்க டிராஃபிக்கில் இருந்து விலகி பாதுகாப்பான இடத்தில் இருக்கீங்களா?',
    te: 'ముందుగా, మీరు ట్రాఫిక్‌కి దూరంగా సురక్షితమైన చోట ఉన్నారా?',
  },
  unsafe: {
    en: "Please move away from the car and the traffic if you can. I'm connecting you to a person from our team now.",
    hi: 'हो सके तो गाड़ी और ट्रैफ़िक से दूर हो जाइए। आपको अभी हमारी टीम के एक व्यक्ति से जोड़ा जा रहा है।',
    kn: 'ಸಾಧ್ಯವಾದರೆ ಕಾರು ಮತ್ತು ಟ್ರಾಫಿಕ್‌ನಿಂದ ದೂರ ಹೋಗಿ. ನಿಮ್ಮನ್ನು ಈಗಲೇ ನಮ್ಮ ತಂಡದ ಒಬ್ಬರಿಗೆ ಕನೆಕ್ಟ್ ಮಾಡುತ್ತಿದ್ದೇನೆ.',
    ta: 'முடிஞ்சா காரிலிருந்தும் டிராஃபிக்கிலிருந்தும் விலகி இருங்க. உங்களை இப்போவே எங்க குழுவில் ஒருவரிடம் இணைக்கிறேன்.',
    te: 'వీలైతే కారు నుండి, ట్రాఫిక్ నుండి దూరంగా ఉండండి. మిమ్మల్ని ఇప్పుడే మా టీమ్‌లో ఒకరికి కలుపుతున్నాను.',
  },
  askBreakdown: {
    en: "What happened? Won't start, a flat tyre, locked out, out of fuel, or does it need towing?",
    hi: 'क्या हुआ? गाड़ी स्टार्ट नहीं हो रही, टायर पंक्चर है, चाबी अंदर रह गई, पेट्रोल खत्म हो गया, या टोइंग चाहिए?',
    kn: 'ಏನಾಯ್ತು? ಕಾರು ಸ್ಟಾರ್ಟ್ ಆಗ್ತಿಲ್ವಾ, ಟೈರ್ ಪಂಕ್ಚರ್ ಆಯ್ತಾ, ಕೀ ಒಳಗೆ ಲಾಕ್ ಆಯ್ತಾ, ಪೆಟ್ರೋಲ್ ಖಾಲಿ ಆಯ್ತಾ, ಅಥವಾ ಟೋಯಿಂಗ್ ಬೇಕಾ?',
    ta: 'என்ன ஆச்சு? கார் ஸ்டார்ட் ஆகலையா, டயர் பஞ்சரா, சாவி உள்ளே லாக் ஆயிடுச்சா, பெட்ரோல் தீர்ந்துடுச்சா, இல்ல டோயிங் வேணுமா?',
    te: 'ఏమైంది? కారు స్టార్ట్ అవ్వట్లేదా, టైర్ పంక్చర్ అయిందా, తాళం లోపల ఉండిపోయిందా, పెట్రోల్ అయిపోయిందా, లేక టోయింగ్ కావాలా?',
  },
  askTowTo: {
    en: 'Where should we tow it to?',
    hi: 'गाड़ी कहाँ तक ले जानी है?',
    kn: 'ಕಾರನ್ನು ಎಲ್ಲಿಗೆ ಟೋ ಮಾಡಬೇಕು?',
    ta: 'காரை எங்கே கொண்டு போகணும்?',
    te: 'కారును ఎక్కడికి తీసుకెళ్లాలి?',
  },
  askWhen: {
    en: 'Do you want the wash now, or later today?',
    hi: 'वॉश अभी चाहिए, या आज बाद में?',
    kn: 'ವಾಶ್ ಈಗಲೇ ಬೇಕಾ, ಅಥವಾ ಇವತ್ತು ಆಮೇಲೆ?',
    ta: 'வாஷ் இப்போவே வேணுமா, இல்ல இன்னைக்கு அப்புறமா?',
    te: 'వాష్ ఇప్పుడే కావాలా, లేక ఈరోజు తర్వాత?',
  },
  askFuel: {
    en: 'Is it petrol, diesel or CNG?',
    hi: 'पेट्रोल है, डीज़ल या CNG?',
    kn: 'ಪೆಟ್ರೋಲ್, ಡೀಸೆಲ್ ಅಥವಾ CNG?',
    ta: 'பெட்ரோலா, டீசலா, இல்ல CNG-யா?',
    te: 'పెట్రోలా, డీజిలా, లేక CNG నా?',
  },
  askSymptoms: {
    en: 'Does the car not start, or just click when you turn the key?',
    hi: 'गाड़ी स्टार्ट नहीं होती, या चाबी घुमाने पर बस टिक-टिक की आवाज़ आती है?',
    kn: 'ಕಾರು ಸ್ಟಾರ್ಟ್ ಆಗಲ್ವಾ, ಅಥವಾ ಕೀ ತಿರುಗಿಸಿದಾಗ ಕ್ಲಿಕ್ ಶಬ್ದ ಮಾತ್ರ ಬರುತ್ತಾ?',
    ta: 'கார் ஸ்டார்ட் ஆகலையா, இல்ல சாவி திருப்பினா கிளிக் சத்தம் மட்டும் வருதா?',
    te: 'కారు స్టార్ట్ అవ్వట్లేదా, లేక తాళం తిప్పితే క్లిక్ శబ్దం మాత్రమే వస్తుందా?',
  },
  whichOne: {
    en: 'Which one?',
    hi: 'कौन सा चाहिए?',
    kn: 'ಯಾವುದು ಬೇಕು?',
    ta: 'எது வேணும்?',
    te: 'ఏది కావాలి?',
  },
  whichOneSorry: {
    en: (p) => `Sorry, which one? ${p.names}?`,
    hi: (p) => `माफ़ कीजिए, कौन सा? ${p.names}?`,
    kn: (p) => `ಕ್ಷಮಿಸಿ, ಯಾವುದು? ${p.names}?`,
    ta: (p) => `மன்னிக்கவும், எது? ${p.names}?`,
    te: (p) => `క్షమించండి, ఏది? ${p.names}?`,
  },
  shallIBook: {
    en: 'Shall I book it?',
    hi: 'बुक कर दें?',
    kn: 'ಬುಕ್ ಮಾಡಲಾ?',
    ta: 'புக் பண்ணட்டுமா?',
    te: 'బుక్ చేయమంటారా?',
  },
  pickedPay: {
    en: (p) => `${p.name}, ${p.price}. Tap Pay on your screen when you're ready.`,
    hi: (p) => `${p.name}, ${p.price}। तैयार हों तो स्क्रीन पर Pay दबाइए।`,
    kn: (p) => `${p.name}, ${p.price}. ರೆಡಿ ಆದಾಗ ಸ್ಕ್ರೀನ್‌ನಲ್ಲಿ Pay ಒತ್ತಿ.`,
    ta: (p) => `${p.name}, ${p.price}. ரெடியானதும் ஸ்கிரீன்ல Pay அழுத்துங்க.`,
    te: (p) => `${p.name}, ${p.price}. రెడీ అయ్యాక స్క్రీన్‌పై Pay నొక్కండి.`,
  },
  onScreen: {
    en: "I've put the options on your screen. Tap one, or just tell me.",
    hi: 'मैंने विकल्प आपकी स्क्रीन पर डाल दिए हैं। किसी एक पर टैप करें, या बस बता दें।',
    kn: 'ಆಯ್ಕೆಗಳನ್ನು ನಿಮ್ಮ ಸ್ಕ್ರೀನ್ ಮೇಲೆ ಹಾಕಿದ್ದೇನೆ. ಒಂದನ್ನು ಟ್ಯಾಪ್ ಮಾಡಿ, ಅಥವಾ ಹೇಳಿ ಸಾಕು.',
    ta: 'ஆப்ஷன்களை உங்க ஸ்கிரீன்ல போட்டிருக்கேன். ஒன்றை டேப் பண்ணுங்க, இல்ல சொன்னா போதும்.',
    te: 'ఆప్షన్లను మీ స్క్రీన్‌పై పెట్టాను. ఒకదాన్ని ట్యాప్ చేయండి, లేదా చెప్పండి చాలు.',
  },
  // "Is someone free now?" before paying: answered from dispatch's own rules
  // (agent-client availability), never guessed.
  availYes: {
    en: (p) => `Yes, a mechanic is free near you right now, about ${p.min} minutes away.`,
    hi: (p) => `जी हाँ, अभी आपके पास एक मैकेनिक फ्री हैं, लगभग ${p.min} मिनट की दूरी पर।`,
    kn: (p) => `ಹೌದು, ಈಗ ನಿಮ್ಮ ಹತ್ತಿರ ಒಬ್ಬ ಮೆಕ್ಯಾನಿಕ್ ಫ್ರೀ ಇದ್ದಾರೆ, ಸುಮಾರು ${p.min} ನಿಮಿಷದ ದೂರದಲ್ಲಿ.`,
    ta: (p) => `ஆமாங்க, இப்போ உங்க பக்கத்துல ஒரு மெக்கானிக் ஃப்ரீயா இருக்காங்க, சுமார் ${p.min} நிமிஷ தூரத்துல.`,
    te: (p) => `అవునండి, ఇప్పుడు మీ దగ్గర ఒక మెకానిక్ ఫ్రీగా ఉన్నారు, సుమారు ${p.min} నిమిషాల దూరంలో.`,
  },
  availNo: {
    en: "Sorry, everyone near you is busy right now. You can still book, and I'll keep looking and call you when someone is on the way. If no one is free, you can cancel for a full refund.",
    hi: 'माफ़ कीजिए, अभी आपके पास सभी बिज़ी हैं। आप फिर भी बुक कर सकते हैं, हम ढूँढते रहेंगे और किसी के निकलते ही आपको कॉल करेंगे। कोई न मिले तो कैंसिल करके पूरा पैसा वापस ले सकते हैं।',
    kn: 'ಕ್ಷಮಿಸಿ, ಈಗ ನಿಮ್ಮ ಹತ್ತಿರ ಎಲ್ಲರೂ ಬ್ಯುಸಿ ಇದ್ದಾರೆ. ಆದರೂ ಬುಕ್ ಮಾಡಬಹುದು, ನಾವು ಹುಡುಕುತ್ತಾ ಇರುತ್ತೇವೆ, ಯಾರಾದರೂ ಹೊರಟ ತಕ್ಷಣ ಕಾಲ್ ಮಾಡುತ್ತೇವೆ. ಯಾರೂ ಸಿಗದಿದ್ದರೆ ಕ್ಯಾನ್ಸಲ್ ಮಾಡಿ ಪೂರ್ತಿ ಹಣ ವಾಪಸ್ ಪಡೆಯಬಹುದು.',
    ta: 'மன்னிக்கவும், இப்போ உங்க பக்கத்துல எல்லாரும் பிஸியா இருக்காங்க. இருந்தாலும் புக் பண்ணலாம், நாங்க தேடிகிட்டே இருப்போம், யாராவது கிளம்பினதும் கால் பண்ணுவோம். யாரும் கிடைக்கலைன்னா கேன்சல் பண்ணி முழு பணத்தையும் திரும்ப வாங்கலாம்.',
    te: 'క్షమించండి, ఇప్పుడు మీ దగ్గర అందరూ బిజీగా ఉన్నారు. అయినా బుక్ చేయవచ్చు, మేము వెతుకుతూనే ఉంటాం, ఎవరైనా బయలుదేరగానే కాల్ చేస్తాం. ఎవరూ దొరకకపోతే క్యాన్సిల్ చేసి పూర్తి డబ్బు తిరిగి పొందవచ్చు.',
  },
  availNoPin: {
    en: "I can tell you who's free once I have your exact location. Please share it on your screen if you can.",
    hi: 'आपकी सही लोकेशन मिलते ही बताया जा सकता है कि कौन फ्री है। हो सके तो स्क्रीन पर लोकेशन शेयर कर दीजिए।',
    kn: 'ನಿಮ್ಮ ಸರಿಯಾದ ಲೊಕೇಶನ್ ಸಿಕ್ಕ ತಕ್ಷಣ ಯಾರು ಫ್ರೀ ಇದ್ದಾರೆ ಅಂತ ಹೇಳ್ತೀನಿ. ಸಾಧ್ಯವಾದರೆ ಸ್ಕ್ರೀನ್‌ನಲ್ಲಿ ಲೊಕೇಶನ್ ಶೇರ್ ಮಾಡಿ.',
    ta: 'உங்க சரியான லொகேஷன் கிடைச்சதும் யாரு ஃப்ரீன்னு சொல்றேன். முடிஞ்சா ஸ்கிரீன்ல லொகேஷனை ஷேர் பண்ணுங்க.',
    te: 'మీ సరైన లొకేషన్ దొరికిన వెంటనే ఎవరు ఫ్రీగా ఉన్నారో చెప్తాను. వీలైతే స్క్రీన్‌పై లొకేషన్ షేర్ చేయండి.',
  },
  availUnknown: {
    en: "Once you book, I'll find the nearest free mechanic and tell you the time.",
    hi: 'बुक करते ही सबसे पास वाले फ्री मैकेनिक को ढूँढकर आपको समय बताया जाएगा।',
    kn: 'ಬುಕ್ ಮಾಡಿದ ತಕ್ಷಣ ಹತ್ತಿರದ ಫ್ರೀ ಮೆಕ್ಯಾನಿಕ್ ಹುಡುಕಿ ಸಮಯ ಹೇಳ್ತೀನಿ.',
    ta: 'புக் பண்ணினதும் பக்கத்துல ஃப்ரீயா இருக்கிற மெக்கானிக்கைத் தேடி நேரத்தைச் சொல்றேன்.',
    te: 'బుక్ చేయగానే దగ్గర్లో ఫ్రీగా ఉన్న మెకానిక్‌ని వెతికి సమయం చెప్తాను.',
  },
  availCheckFirst: {
    en: "Sure, I'll check who's free near you.",
    hi: 'जी, आपके पास कौन फ्री है, हम देख लेंगे।',
    kn: 'ಸರಿ, ನಿಮ್ಮ ಹತ್ತಿರ ಯಾರು ಫ್ರೀ ಇದ್ದಾರೆ ಅಂತ ನೋಡ್ತೀನಿ.',
    ta: 'சரிங்க, உங்க பக்கத்துல யாரு ஃப்ரீயா இருக்காங்கன்னு பார்க்கிறேன்.',
    te: 'సరే, మీ దగ్గర ఎవరు ఫ్రీగా ఉన్నారో చూస్తాను.',
  },
  payWhenReady: {
    en: "Tap Pay on your screen when you're ready.",
    hi: 'तैयार हों तो स्क्रीन पर Pay दबाइए।',
    kn: 'ರೆಡಿ ಆದಾಗ ಸ್ಕ್ರೀನ್‌ನಲ್ಲಿ Pay ಒತ್ತಿ.',
    ta: 'ரெடியானதும் ஸ்கிரீன்ல Pay அழுத்துங்க.',
    te: 'రెడీ అయ్యాక స్క్రీన్‌పై Pay నొక్కండి.',
  },
  payUnclear: {
    en: "Sorry, I didn't catch that. When you're ready, tap Pay on your screen. You can also ask me who's free, or change the option.",
    hi: 'माफ़ कीजिए, समझ नहीं आया। तैयार हों तो स्क्रीन पर Pay दबाइए। आप पूछ सकते हैं कि कौन फ्री है, या विकल्प बदल सकते हैं।',
    kn: 'ಕ್ಷಮಿಸಿ, ಅರ್ಥ ಆಗಲಿಲ್ಲ. ರೆಡಿ ಆದಾಗ ಸ್ಕ್ರೀನ್‌ನಲ್ಲಿ Pay ಒತ್ತಿ. ಯಾರು ಫ್ರೀ ಇದ್ದಾರೆ ಅಂತ ಕೇಳಬಹುದು, ಅಥವಾ ಆಯ್ಕೆ ಬದಲಿಸಬಹುದು.',
    ta: 'மன்னிக்கவும், புரியலை. ரெடியானதும் ஸ்கிரீன்ல Pay அழுத்துங்க. யாரு ஃப்ரீன்னு கேட்கலாம், இல்ல ஆப்ஷனை மாத்தலாம்.',
    te: 'క్షమించండి, అర్థం కాలేదు. రెడీ అయ్యాక స్క్రీన్‌పై Pay నొక్కండి. ఎవరు ఫ్రీగా ఉన్నారో అడగవచ్చు, లేదా ఆప్షన్ మార్చవచ్చు.',
  },
  payUnclearAgain: {
    en: "Sorry, I still didn't get that. If you'd like to talk to someone from our team, just say so.",
    hi: 'माफ़ कीजिए, अब भी समझ नहीं आया। हमारी टीम से बात करनी हो तो बस बता दीजिए।',
    kn: 'ಕ್ಷಮಿಸಿ, ಇನ್ನೂ ಅರ್ಥ ಆಗಲಿಲ್ಲ. ನಮ್ಮ ತಂಡದವರ ಜೊತೆ ಮಾತಾಡಬೇಕಾದರೆ ಹೇಳಿ ಸಾಕು.',
    ta: 'மன்னிக்கவும், இன்னும் புரியலை. எங்க குழுவில் யாரிடமாவது பேசணும்னா சொல்லுங்க போதும்.',
    te: 'క్షమించండి, ఇంకా అర్థం కాలేదు. మా టీమ్‌లో ఎవరితోనైనా మాట్లాడాలంటే చెప్పండి చాలు.',
  },
  booked: {
    en: "Booked. I'm finding your mechanic now.",
    hi: 'बुक हो गया। अब आपके लिए मैकेनिक ढूँढा जा रहा है।',
    kn: 'ಬುಕ್ ಆಯ್ತು. ಈಗ ನಿಮಗೆ ಮೆಕ್ಯಾನಿಕ್ ಹುಡುಕುತ್ತಿದ್ದೇನೆ.',
    ta: 'புக் ஆயிடுச்சு. இப்போ உங்களுக்கு மெக்கானிக்கைத் தேடுறேன்.',
    te: 'బుక్ అయింది. ఇప్పుడు మీకు మెకానిక్‌ని వెతుకుతున్నాను.',
  },
  priceChosen: {
    en: (p) => `${p.name} is ${p.price}, all included. Tap Pay on your screen when you're ready.`,
    hi: (p) => `${p.name} ${p.price} का है, सब कुछ शामिल। तैयार हों तो स्क्रीन पर Pay दबाइए।`,
    ta: (p) => `${p.name} ${p.price}, எல்லாமே சேர்த்து. ரெடியானதும் ஸ்கிரீன்ல Pay அழுத்துங்க.`,
  },
  bookedSearching: {
    en: "Booked. I'm searching for mechanics near you now. As soon as one accepts, I'll call you back, and you'll see them on your screen.",
    hi: 'बुक हो गया। अभी आपके पास के मैकेनिक ढूँढ रहे हैं। जैसे ही कोई हाँ कहेगा, हम आपको वापस कॉल करेंगे, और आप स्क्रीन पर भी देख पाएँगे।',
    ta: 'புக் ஆயிடுச்சு. இப்போ உங்க பக்கத்துல இருக்கிற மெக்கானிக்கைத் தேடுறோம். யாராவது ஒத்துக்கிட்டதும் உங்களுக்கு திரும்ப கால் பண்றோம், ஸ்கிரீன்லயும் பார்க்கலாம்.',
  },
  assignedEnd: {
    en: (p) => `${p.name} is on the way, about ${p.min} minutes from you. You'll see it on your screen too.`,
    hi: (p) => `${p.name} रास्ते में हैं, आपसे लगभग ${p.min} मिनट दूर। यह आपकी स्क्रीन पर भी दिखेगा।`,
    kn: (p) => `${p.name} ದಾರಿಯಲ್ಲಿದ್ದಾರೆ, ನಿಮ್ಮಿಂದ ಸುಮಾರು ${p.min} ನಿಮಿಷ ದೂರ. ಇದು ನಿಮ್ಮ ಸ್ಕ್ರೀನ್‌ನಲ್ಲೂ ಕಾಣುತ್ತದೆ.`,
    ta: (p) => `${p.name} வந்துகிட்டு இருக்காங்க, உங்ககிட்ட இருந்து சுமார் ${p.min} நிமிஷம். இது உங்க ஸ்கிரீன்லயும் தெரியும்.`,
    te: (p) => `${p.name} దారిలో ఉన్నారు, మీకు సుమారు ${p.min} నిమిషాల దూరంలో. ఇది మీ స్క్రీన్‌పై కూడా కనిపిస్తుంది.`,
  },
  takingLonger: {
    en: "It's taking a little longer than usual. I'll call you as soon as someone's on the way, and you can watch it on your screen.",
    hi: 'आज थोड़ा ज़्यादा समय लग रहा है। जैसे ही कोई रास्ते में होगा, आपको कॉल किया जाएगा, और आप स्क्रीन पर भी देख सकते हैं।',
    kn: 'ಸ್ವಲ್ಪ ಹೆಚ್ಚು ಸಮಯ ಆಗ್ತಿದೆ. ಯಾರಾದರೂ ಹೊರಟ ತಕ್ಷಣ ನಿಮಗೆ ಕಾಲ್ ಮಾಡುತ್ತೇನೆ, ಸ್ಕ್ರೀನ್‌ನಲ್ಲೂ ನೋಡಬಹುದು.',
    ta: 'வழக்கத்தை விட கொஞ்சம் நேரம் ஆகுது. யாராவது கிளம்பினதும் உங்களுக்கு கால் பண்றேன், ஸ்கிரீன்லயும் பார்க்கலாம்.',
    te: 'మామూలు కంటే కొంచెం ఎక్కువ సమయం పడుతోంది. ఎవరైనా బయలుదేరగానే మీకు కాల్ చేస్తాను, స్క్రీన్‌పై కూడా చూడవచ్చు.',
  },
  goodbye: {
    en: 'Thank you for calling CarFix. Goodbye.',
    hi: 'CarFix को कॉल करने के लिए धन्यवाद। नमस्ते।',
    kn: 'CarFix ಗೆ ಕಾಲ್ ಮಾಡಿದ್ದಕ್ಕೆ ಧನ್ಯವಾದ.',
    ta: 'CarFix-க்கு கால் பண்ணதுக்கு நன்றி.',
    te: 'CarFix కి కాల్ చేసినందుకు ధన్యవాదాలు.',
  },

  /* news (section 9, the Voice column) */
  newsAssigned: {
    en: (p) => `Good news: ${p.name} is on the way, about ${p.min} minutes from you.`,
    hi: (p) => `अच्छी खबर: ${p.name} रास्ते में हैं, आपसे लगभग ${p.min} मिनट दूर।`,
    kn: (p) => `ಒಳ್ಳೆ ಸುದ್ದಿ: ${p.name} ದಾರಿಯಲ್ಲಿದ್ದಾರೆ, ನಿಮ್ಮಿಂದ ಸುಮಾರು ${p.min} ನಿಮಿಷ ದೂರ.`,
    ta: (p) => `நல்ல செய்தி: ${p.name} வந்துகிட்டு இருக்காங்க, சுமார் ${p.min} நிமிஷத்தில் வருவாங்க.`,
    te: (p) => `మంచి వార్త: ${p.name} దారిలో ఉన్నారు, మీకు సుమారు ${p.min} నిమిషాల దూరంలో.`,
  },
  newsAssignedAfterCancel: {
    en: (p) => `The good news: ${p.name} is already on the way, about ${p.min} minutes from you.`,
    hi: (p) => `अच्छी खबर यह है कि ${p.name} रास्ते में हैं, आपसे लगभग ${p.min} मिनट दूर।`,
    kn: (p) => `ಒಳ್ಳೆ ಸುದ್ದಿ: ${p.name} ಈಗಾಗಲೇ ದಾರಿಯಲ್ಲಿದ್ದಾರೆ, ನಿಮ್ಮಿಂದ ಸುಮಾರು ${p.min} ನಿಮಿಷ ದೂರ.`,
    ta: (p) => `நல்ல செய்தி: ${p.name} ஏற்கனவே வந்துகிட்டு இருக்காங்க, சுமார் ${p.min} நிமிஷத்தில் வருவாங்க.`,
    te: (p) => `మంచి వార్త: ${p.name} ఇప్పటికే దారిలో ఉన్నారు, మీకు సుమారు ${p.min} నిమిషాల దూరంలో.`,
  },
  newsLate: {
    en: (p) => `I'm sorry, ${p.name} is running late, about ${p.min} minutes now. If you'd rather not wait, I can cancel and refund you.`,
    hi: (p) => `माफ़ कीजिए, ${p.name} को देर हो रही है, अब लगभग ${p.min} मिनट। अगर आप इंतज़ार नहीं करना चाहते, तो बुकिंग कैंसिल करके पूरे पैसे वापस किए जा सकते हैं।`,
    kn: (p) => `ಕ್ಷಮಿಸಿ, ${p.name} ಬರೋದು ತಡ ಆಗ್ತಿದೆ, ಈಗ ಸುಮಾರು ${p.min} ನಿಮಿಷ. ಕಾಯಲು ಇಷ್ಟವಿಲ್ಲದಿದ್ದರೆ, ಕ್ಯಾನ್ಸಲ್ ಮಾಡಿ ಹಣ ವಾಪಸ್ ಕೊಡಬಹುದು.`,
    ta: (p) => `மன்னிக்கவும், ${p.name} வர தாமதம் ஆகுது, இப்போ சுமார் ${p.min} நிமிஷம். காத்திருக்க விருப்பம் இல்லைன்னா, கேன்சல் பண்ணி பணத்தைத் திருப்பித் தரலாம்.`,
    te: (p) => `క్షమించండి, ${p.name} రావడం ఆలస్యం అవుతోంది, ఇప్పుడు సుమారు ${p.min} నిమిషాలు. మీకు వేచి ఉండటం ఇష్టం లేకపోతే, క్యాన్సిల్ చేసి డబ్బు తిరిగి ఇవ్వగలను.`,
  },
  newsNoPartner: {
    en: (p) => `I'm sorry, no mechanic near you is free right now. I can keep trying, or cancel and refund your ${p.amount}. What would you like?`,
    hi: (p) => `माफ़ कीजिए, अभी आपके पास कोई मैकेनिक खाली नहीं है। हम कोशिश जारी रख सकते हैं, या कैंसिल करके आपके ${p.amount} वापस कर सकते हैं। आप क्या चाहेंगे?`,
    kn: (p) => `ಕ್ಷಮಿಸಿ, ಈಗ ನಿಮ್ಮ ಹತ್ತಿರ ಯಾವ ಮೆಕ್ಯಾನಿಕ್ ಕೂಡ ಫ್ರೀ ಇಲ್ಲ. ಹುಡುಕುತ್ತಲೇ ಇರಬಹುದು, ಅಥವಾ ಕ್ಯಾನ್ಸಲ್ ಮಾಡಿ ನಿಮ್ಮ ${p.amount} ವಾಪಸ್ ಕೊಡಬಹುದು. ಏನು ಮಾಡಲಿ?`,
    ta: (p) => `மன்னிக்கவும், இப்போ உங்க பக்கத்தில் எந்த மெக்கானிக்கும் ஃப்ரீயா இல்லை. தொடர்ந்து தேடலாம், இல்ல கேன்சல் பண்ணி உங்க ${p.amount} திருப்பித் தரலாம். என்ன பண்ணலாம்?`,
    te: (p) => `క్షమించండి, ఇప్పుడు మీ దగ్గర ఏ మెకానిక్ ఖాళీగా లేరు. వెతుకుతూనే ఉండొచ్చు, లేదా క్యాన్సిల్ చేసి మీ ${p.amount} తిరిగి ఇవ్వొచ్చు. ఏం చేయమంటారు?`,
  },
  newsNoPartnerLast: {
    en: (p) => `I'm sorry, still no mechanic near you is free. I can cancel and refund your ${p.amount}, or connect you to someone from our team. What would you like?`,
    hi: (p) => `माफ़ कीजिए, अभी भी आपके पास कोई मैकेनिक खाली नहीं है। कैंसिल करके आपके ${p.amount} वापस कर सकते हैं, या आपको हमारी टीम से जोड़ सकते हैं। आप क्या चाहेंगे?`,
  },
  newsPartnerCancelled: {
    en: (p) => `I'm sorry, ${p.name} had to cancel. I'm already finding someone else, and I'll call you as soon as someone's on the way.`,
    hi: (p) => `माफ़ कीजिए, ${p.name} को कैंसिल करना पड़ा। किसी और को ढूँढा जा रहा है, और जैसे ही कोई रास्ते में होगा, आपको कॉल किया जाएगा।`,
    kn: (p) => `ಕ್ಷಮಿಸಿ, ${p.name} ಅವರು ಕ್ಯಾನ್ಸಲ್ ಮಾಡಬೇಕಾಯ್ತು. ಈಗಾಗಲೇ ಬೇರೆಯವರನ್ನು ಹುಡುಕುತ್ತಿದ್ದೇನೆ, ಯಾರಾದರೂ ಹೊರಟ ತಕ್ಷಣ ಕಾಲ್ ಮಾಡುತ್ತೇನೆ.`,
    ta: (p) => `மன்னிக்கவும், ${p.name} கேன்சல் பண்ண வேண்டியதாயிடுச்சு. ஏற்கனவே வேற ஒருவரைத் தேடுறேன், யாராவது கிளம்பினதும் கால் பண்றேன்.`,
    te: (p) => `క్షమించండి, ${p.name} క్యాన్సిల్ చేయాల్సి వచ్చింది. ఇప్పటికే వేరేవారిని వెతుకుతున్నాను, ఎవరైనా బయలుదేరగానే కాల్ చేస్తాను.`,
  },
  newsPartnerCancelledShort: {
    en: (p) => `I'm sorry, ${p.name} had to cancel.`,
    hi: (p) => `माफ़ कीजिए, ${p.name} को कैंसिल करना पड़ा।`,
    kn: (p) => `ಕ್ಷಮಿಸಿ, ${p.name} ಅವರು ಕ್ಯಾನ್ಸಲ್ ಮಾಡಬೇಕಾಯ್ತು.`,
    ta: (p) => `மன்னிக்கவும், ${p.name} கேன்சல் பண்ண வேண்டியதாயிடுச்சு.`,
    te: (p) => `క్షమించండి, ${p.name} క్యాన్సిల్ చేయాల్సి వచ్చింది.`,
  },

  /* a status call */
  statusFinding: {
    en: "I'm still finding your mechanic. You can watch it on your screen.",
    hi: 'आपके लिए मैकेनिक ढूँढा जा रहा है। आप स्क्रीन पर भी देख सकते हैं।',
    kn: 'ನಿಮಗೆ ಮೆಕ್ಯಾನಿಕ್ ಹುಡುಕುತ್ತಿದ್ದೇನೆ. ಸ್ಕ್ರೀನ್‌ನಲ್ಲೂ ನೋಡಬಹುದು.',
    ta: 'உங்களுக்கு மெக்கானிக்கைத் தேடிகிட்டு இருக்கேன். ஸ்கிரீன்லயும் பார்க்கலாம்.',
    te: 'మీకు మెకానిక్‌ని వెతుకుతున్నాను. స్క్రీన్‌పై కూడా చూడవచ్చు.',
  },
  statusOnWay: {
    en: (p) => `${p.name} is on the way, about ${p.min} minutes from you${p.clock ? `, by ${p.clock}` : ''}.`,
    hi: (p) => `${p.name} रास्ते में हैं, लगभग ${p.min} मिनट में पहुँचेंगे${p.clock ? `, ${p.clock} तक` : ''}।`,
    kn: (p) => `${p.name} ದಾರಿಯಲ್ಲಿದ್ದಾರೆ, ಸುಮಾರು ${p.min} ನಿಮಿಷದಲ್ಲಿ ಬರುತ್ತಾರೆ${p.clock ? `, ${p.clock} ಒಳಗೆ` : ''}.`,
    ta: (p) => `${p.name} வந்துகிட்டு இருக்காங்க, சுமார் ${p.min} நிமிஷத்தில் வருவாங்க${p.clock ? `, ${p.clock}க்குள்` : ''}.`,
    te: (p) => `${p.name} దారిలో ఉన్నారు, సుమారు ${p.min} నిమిషాల్లో వస్తారు${p.clock ? `, ${p.clock} లోపు` : ''}.`,
  },
  statusArrived: {
    en: (p) => `${p.name} has arrived.`,
    hi: (p) => `${p.name} पहुँच गए हैं।`,
    kn: (p) => `${p.name} ಬಂದಿದ್ದಾರೆ.`,
    ta: (p) => `${p.name} வந்துட்டாங்க.`,
    te: (p) => `${p.name} వచ్చేశారు.`,
  },
  statusStarted: {
    en: (p) => `${p.name} is working on your car.`,
    hi: (p) => `${p.name} आपकी गाड़ी पर काम कर रहे हैं।`,
    kn: (p) => `${p.name} ನಿಮ್ಮ ಕಾರಿನ ಕೆಲಸ ಮಾಡುತ್ತಿದ್ದಾರೆ.`,
    ta: (p) => `${p.name} உங்க காரில் வேலை பார்த்துகிட்டு இருக்காங்க.`,
    te: (p) => `${p.name} మీ కారుపై పని చేస్తున్నారు.`,
  },
  statusDone: {
    en: (p) => `It's done. You paid ${p.amount}.`,
    hi: (p) => `काम हो गया। आपने ${p.amount} दिए।`,
    kn: (p) => `ಕೆಲಸ ಮುಗಿಯಿತು. ನೀವು ${p.amount} ಕೊಟ್ಟಿದ್ದೀರಿ.`,
    ta: (p) => `வேலை முடிஞ்சது. நீங்க ${p.amount} கட்டியிருக்கீங்க.`,
    te: (p) => `పని పూర్తయింది. మీరు ${p.amount} కట్టారు.`,
  },
  statusCancelledRefund: {
    en: (p) => `This booking is cancelled. ${p.amount} is on its way back to you.`,
    hi: (p) => `यह बुकिंग कैंसिल हो चुकी है। ${p.amount} आपको वापस भेजे जा रहे हैं।`,
    kn: (p) => `ಈ ಬುಕಿಂಗ್ ಕ್ಯಾನ್ಸಲ್ ಆಗಿದೆ. ${p.amount} ನಿಮಗೆ ವಾಪಸ್ ಬರುತ್ತಿದೆ.`,
    ta: (p) => `இந்த புக்கிங் கேன்சல் ஆயிடுச்சு. ${p.amount} உங்களுக்குத் திரும்ப வருது.`,
    te: (p) => `ఈ బుకింగ్ క్యాన్సిల్ అయింది. ${p.amount} మీకు తిరిగి వస్తోంది.`,
  },
  statusCancelledFree: {
    en: 'This booking is cancelled. Nothing was charged.',
    hi: 'यह बुकिंग कैंसिल हो चुकी है। कोई पैसा नहीं कटा।',
    kn: 'ಈ ಬುಕಿಂಗ್ ಕ್ಯಾನ್ಸಲ್ ಆಗಿದೆ. ಯಾವುದೇ ಹಣ ಕಟ್ ಆಗಿಲ್ಲ.',
    ta: 'இந்த புக்கிங் கேன்சல் ஆயிடுச்சு. எந்த பணமும் எடுக்கப்படலை.',
    te: 'ఈ బుకింగ్ క్యాన్సిల్ అయింది. ఏ డబ్బూ కట్ కాలేదు.',
  },
  howHelp: {
    en: 'How can I help?',
    hi: 'बताइए, क्या मदद करूँ?',
    kn: 'ಹೇಗೆ ಸಹಾಯ ಮಾಡಲಿ?',
    ta: 'எப்படி உதவலாம்?',
    te: 'ఎలా సహాయం చేయగలను?',
  },
  anythingElse: {
    en: 'Is there anything else I can help with?',
    hi: 'और कुछ मदद चाहिए?',
    kn: 'ಇನ್ನೇನಾದರೂ ಸಹಾಯ ಬೇಕಾ?',
    ta: 'வேற ஏதாவது உதவி வேணுமா?',
    te: 'ఇంకా ఏమైనా సహాయం కావాలా?',
  },
  waitOk: {
    en: (p) => `Okay. ${p.name} is on the way, and you can follow it on your screen.`,
    hi: (p) => `ठीक है। ${p.name} रास्ते में हैं, आप स्क्रीन पर देख सकते हैं।`,
    kn: (p) => `ಸರಿ. ${p.name} ದಾರಿಯಲ್ಲಿದ್ದಾರೆ, ಸ್ಕ್ರೀನ್‌ನಲ್ಲಿ ನೋಡಬಹುದು.`,
    ta: (p) => `சரி. ${p.name} வந்துகிட்டு இருக்காங்க, ஸ்கிரீன்ல பார்க்கலாம்.`,
    te: (p) => `సరే. ${p.name} దారిలో ఉన్నారు, స్క్రీన్‌పై చూడవచ్చు.`,
  },

  /* cancel by voice (section 3) */
  cancelConfirmFree: {
    en: (p) => `Cancel the ${p.service}? Nothing has been charged.`,
    hi: (p) => `${p.service} कैंसिल कर दें? कोई पैसा नहीं कटा है।`,
    kn: (p) => `${p.service} ಕ್ಯಾನ್ಸಲ್ ಮಾಡಲಾ? ಯಾವುದೇ ಹಣ ಕಟ್ ಆಗಿಲ್ಲ.`,
    ta: (p) => `${p.service} கேன்சல் பண்ணட்டுமா? எந்த பணமும் எடுக்கப்படலை.`,
    te: (p) => `${p.service} క్యాన్సిల్ చేయమంటారా? ఏ డబ్బూ కట్ కాలేదు.`,
  },
  cancelConfirmPaid: {
    en: (p) => `Cancel the ${p.service} and refund ${p.amount}?`,
    hi: (p) => `${p.service} कैंसिल करके ${p.amount} वापस कर दें?`,
    kn: (p) => `${p.service} ಕ್ಯಾನ್ಸಲ್ ಮಾಡಿ ${p.amount} ವಾಪಸ್ ಮಾಡಲಾ?`,
    ta: (p) => `${p.service} கேன்சல் பண்ணி ${p.amount} திருப்பித் தரட்டுமா?`,
    te: (p) => `${p.service} క్యాన్సిల్ చేసి ${p.amount} తిరిగి ఇవ్వమంటారా?`,
  },
  cancelConfirmAssigned: {
    en: (p) => `${p.name} is already on the way to you. Do you still want to cancel the ${p.service} and get ${p.amount} back?`,
    hi: (p) => `${p.name} आपकी तरफ़ आ रहे हैं। क्या आप फिर भी ${p.service} कैंसिल करके ${p.amount} वापस लेना चाहते हैं?`,
    kn: (p) => `${p.name} ಈಗಾಗಲೇ ನಿಮ್ಮ ಕಡೆ ಬರುತ್ತಿದ್ದಾರೆ. ಆದರೂ ${p.service} ಕ್ಯಾನ್ಸಲ್ ಮಾಡಿ ${p.amount} ವಾಪಸ್ ಬೇಕಾ?`,
    ta: (p) => `${p.name} ஏற்கனவே உங்ககிட்ட வந்துகிட்டு இருக்காங்க. இருந்தாலும் ${p.service} கேன்சல் பண்ணி ${p.amount} திருப்பி வேணுமா?`,
    te: (p) => `${p.name} ఇప్పటికే మీ దగ్గరికి వస్తున్నారు. అయినా ${p.service} క్యాన్సిల్ చేసి ${p.amount} తిరిగి కావాలా?`,
  },
  cancelledFree: {
    en: "Done, I've cancelled it. Nothing was charged.",
    hi: 'हो गया, बुकिंग कैंसिल कर दी गई है। कोई पैसा नहीं कटा।',
    kn: 'ಆಯ್ತು, ಕ್ಯಾನ್ಸಲ್ ಮಾಡಿದ್ದೇನೆ. ಯಾವುದೇ ಹಣ ಕಟ್ ಆಗಿಲ್ಲ.',
    ta: 'சரி, கேன்சல் பண்ணிட்டேன். எந்த பணமும் எடுக்கப்படலை.',
    te: 'అయింది, క్యాన్సిల్ చేశాను. ఏ డబ్బూ కట్ కాలేదు.',
  },
  cancelledRefund: {
    en: (p) => `Done. ${p.amount} is on its way back to you.`,
    hi: (p) => `हो गया। ${p.amount} आपको वापस भेजे जा रहे हैं।`,
    kn: (p) => `ಆಯ್ತು. ${p.amount} ನಿಮಗೆ ವಾಪಸ್ ಬರುತ್ತಿದೆ.`,
    ta: (p) => `சரி. ${p.amount} உங்களுக்குத் திரும்ப வருது.`,
    te: (p) => `అయింది. ${p.amount} మీకు తిరిగి వస్తోంది.`,
  },
  cancelKept: {
    en: "Okay, I haven't cancelled anything. Your booking stays as it is.",
    hi: 'ठीक है, कुछ कैंसिल नहीं किया गया। आपकी बुकिंग वैसी ही है।',
    kn: 'ಸರಿ, ಏನೂ ಕ್ಯಾನ್ಸಲ್ ಮಾಡಿಲ್ಲ. ನಿಮ್ಮ ಬುಕಿಂಗ್ ಹಾಗೆಯೇ ಇದೆ.',
    ta: 'சரி, எதையும் கேன்சல் பண்ணலை. உங்க புக்கிங் அப்படியே இருக்கு.',
    te: 'సరే, ఏదీ క్యాన్సిల్ చేయలేదు. మీ బుకింగ్ అలాగే ఉంది.',
  },
  cancelWithYou: {
    en: (p) => `${p.name} is already with you, so let me connect you to someone from our team.`,
    hi: (p) => `${p.name} आपके पास पहुँच चुके हैं, इसलिए आपको हमारी टीम से जोड़ा जा रहा है।`,
    kn: (p) => `${p.name} ಈಗಾಗಲೇ ನಿಮ್ಮ ಬಳಿ ಇದ್ದಾರೆ, ಅದಕ್ಕೆ ನಿಮ್ಮನ್ನು ನಮ್ಮ ತಂಡದವರಿಗೆ ಕನೆಕ್ಟ್ ಮಾಡುತ್ತೇನೆ.`,
    ta: (p) => `${p.name} ஏற்கனவே உங்ககிட்ட இருக்காங்க, அதனால உங்களை எங்க குழுவில் ஒருவரிடம் இணைக்கிறேன்.`,
    te: (p) => `${p.name} ఇప్పటికే మీ దగ్గర ఉన్నారు, అందుకే మిమ్మల్ని మా టీమ్‌లో ఒకరికి కలుపుతున్నాను.`,
  },
  completedProblem: {
    en: "This job is already done. If something's wrong with the work, let me connect you to someone from our team.",
    hi: 'यह काम पूरा हो चुका है। अगर काम में कोई दिक्कत है, तो आपको हमारी टीम से जोड़ा जा रहा है।',
  },
  refundSent: {
    en: (p) => `Your refund of ${p.amount} has been sent. It's on its way back to you.`,
    hi: (p) => `आपके ${p.amount} का रिफंड भेज दिया गया है।`,
    kn: (p) => `ನಿಮ್ಮ ${p.amount} ರಿಫಂಡ್ ಕಳಿಸಲಾಗಿದೆ.`,
    ta: (p) => `உங்க ${p.amount} ரீஃபண்ட் அனுப்பியாச்சு.`,
    te: (p) => `మీ ${p.amount} రీఫండ్ పంపించాం.`,
  },
  refundNone: {
    en: 'Nothing has been refunded, because your booking is still active. Do you want to cancel it?',
    hi: 'अभी कोई रिफंड नहीं है, क्योंकि आपकी बुकिंग चालू है। क्या आप इसे कैंसिल करना चाहते हैं?',
    kn: 'ನಿಮ್ಮ ಬುಕಿಂಗ್ ಇನ್ನೂ ಚಾಲ್ತಿಯಲ್ಲಿದೆ, ಅದಕ್ಕೆ ರಿಫಂಡ್ ಇಲ್ಲ. ಕ್ಯಾನ್ಸಲ್ ಮಾಡಬೇಕಾ?',
    ta: 'உங்க புக்கிங் இன்னும் ஆக்டிவா இருக்கு, அதனால ரீஃபண்ட் இல்லை. கேன்சல் பண்ணணுமா?',
    te: 'మీ బుకింగ్ ఇంకా యాక్టివ్‌గా ఉంది, అందుకే రీఫండ్ లేదు. క్యాన్సిల్ చేయమంటారా?',
  },
  callMechanic: {
    en: (p) => `I can't connect you to ${p.name} directly yet. Shall I connect you to someone from our team?`,
    hi: (p) => `अभी ${p.name} से सीधे बात नहीं करवा सकते। क्या आपको हमारी टीम के किसी व्यक्ति से जोड़ दें?`,
    kn: (p) => `ಈಗ ${p.name} ಅವರಿಗೆ ನೇರವಾಗಿ ಕನೆಕ್ಟ್ ಮಾಡಲು ಆಗಲ್ಲ. ನಮ್ಮ ತಂಡದವರಿಗೆ ಕನೆಕ್ಟ್ ಮಾಡಲಾ?`,
    ta: (p) => `இப்போ ${p.name} கிட்ட நேரடியா இணைக்க முடியாது. எங்க குழுவில் ஒருவரிடம் இணைக்கட்டுமா?`,
    te: (p) => `ఇప్పుడు ${p.name} గారికి నేరుగా కలపలేను. మా టీమ్‌లో ఒకరికి కలపమంటారా?`,
  },
  handover: {
    en: "I'm connecting you to someone from our team now. Please stay on the line.",
    hi: 'आपको अभी हमारी टीम से जोड़ा जा रहा है। कृपया लाइन पर बने रहें।',
    kn: 'ನಿಮ್ಮನ್ನು ಈಗ ನಮ್ಮ ತಂಡದವರಿಗೆ ಕನೆಕ್ಟ್ ಮಾಡುತ್ತಿದ್ದೇನೆ. ದಯವಿಟ್ಟು ಲೈನ್‌ನಲ್ಲೇ ಇರಿ.',
    ta: 'உங்களை இப்போ எங்க குழுவில் ஒருவரிடம் இணைக்கிறேன். லைன்ல இருங்க.',
    te: 'మిమ్మల్ని ఇప్పుడే మా టీమ్‌లో ఒకరికి కలుపుతున్నాను. దయచేసి లైన్‌లో ఉండండి.',
  },
  keepTrying: {
    en: "Okay, I'll keep looking. I'll call you as soon as someone's free.",
    hi: 'ठीक है, खोज जारी है। जैसे ही कोई खाली होगा, आपको कॉल किया जाएगा।',
    kn: 'ಸರಿ, ಹುಡುಕುತ್ತಲೇ ಇರುತ್ತೇನೆ. ಯಾರಾದರೂ ಫ್ರೀ ಆದ ತಕ್ಷಣ ಕಾಲ್ ಮಾಡುತ್ತೇನೆ.',
    ta: 'சரி, தொடர்ந்து தேடுறேன். யாராவது ஃப்ரீ ஆனதும் கால் பண்றேன்.',
    te: 'సరే, వెతుకుతూనే ఉంటాను. ఎవరైనా ఖాళీ అవ్వగానే కాల్ చేస్తాను.',
  },

  /* payment (on screen) */
  paymentFailed: {
    en: "The payment didn't go through. Nothing was taken. Want to try again?",
    hi: 'पेमेंट नहीं हुआ। कोई पैसा नहीं कटा। फिर से कोशिश करें?',
    kn: 'ಪೇಮೆಂಟ್ ಆಗಲಿಲ್ಲ. ಯಾವುದೇ ಹಣ ಕಟ್ ಆಗಿಲ್ಲ. ಮತ್ತೆ ಪ್ರಯತ್ನಿಸುತ್ತೀರಾ?',
    ta: 'பேமெண்ட் ஆகலை. எந்த பணமும் எடுக்கப்படலை. மறுபடி முயற்சி பண்றீங்களா?',
    te: 'పేమెంట్ జరగలేదు. ఏ డబ్బూ కట్ కాలేదు. మళ్ళీ ప్రయత్నిస్తారా?',
  },
  payAgain: {
    en: 'Okay. Tap Pay on your screen again.',
    hi: 'ठीक है। स्क्रीन पर फिर से Pay दबाइए।',
    kn: 'ಸರಿ. ಸ್ಕ್ರೀನ್‌ನಲ್ಲಿ ಮತ್ತೆ Pay ಒತ್ತಿ.',
    ta: 'சரி. ஸ்கிரீன்ல மறுபடி Pay அழுத்துங்க.',
    te: 'సరే. స్క్రీన్‌పై మళ్ళీ Pay నొక్కండి.',
  },
  paymentFailedTwice: {
    en: "I'm sorry, the payment didn't go through again. Nothing was taken. Let me connect you to someone from our team.",
    hi: 'माफ़ कीजिए, पेमेंट फिर से नहीं हुआ। कोई पैसा नहीं कटा। आपको हमारी टीम से जोड़ा जा रहा है।',
    kn: 'ಕ್ಷಮಿಸಿ, ಪೇಮೆಂಟ್ ಮತ್ತೆ ಆಗಲಿಲ್ಲ. ಯಾವುದೇ ಹಣ ಕಟ್ ಆಗಿಲ್ಲ. ನಿಮ್ಮನ್ನು ನಮ್ಮ ತಂಡದವರಿಗೆ ಕನೆಕ್ಟ್ ಮಾಡುತ್ತೇನೆ.',
    ta: 'மன்னிக்கவும், பேமெண்ட் மறுபடியும் ஆகலை. எந்த பணமும் எடுக்கப்படலை. உங்களை எங்க குழுவில் ஒருவரிடம் இணைக்கிறேன்.',
    te: 'క్షమించండి, పేమెంట్ మళ్ళీ జరగలేదు. ఏ డబ్బూ కట్ కాలేదు. మిమ్మల్ని మా టీమ్‌లో ఒకరికి కలుపుతున్నాను.',
  },

  /* the rarer fallbacks (section 3, "When something goes wrong") */
  outOfScope: {
    en: 'Right now I can book a wash, breakdown help or a battery. Shall I connect you to someone from our team?',
    hi: 'अभी यहाँ वॉश, ब्रेकडाउन मदद या बैटरी ही बुक हो सकती है। क्या आपको हमारी टीम से जोड़ दें?',
    kn: 'ಈಗ ವಾಶ್, ಬ್ರೇಕ್‌ಡೌನ್ ಸಹಾಯ ಅಥವಾ ಬ್ಯಾಟರಿ ಮಾತ್ರ ಬುಕ್ ಮಾಡಬಹುದು. ನಮ್ಮ ತಂಡದವರಿಗೆ ಕನೆಕ್ಟ್ ಮಾಡಲಾ?',
    ta: 'இப்போ வாஷ், பிரேக்டவுன் உதவி அல்லது பேட்டரி மட்டும் புக் பண்ணலாம். எங்க குழுவில் ஒருவரிடம் இணைக்கட்டுமா?',
    te: 'ఇప్పుడు వాష్, బ్రేక్‌డౌన్ సహాయం లేదా బ్యాటరీ మాత్రమే బుక్ చేయగలను. మా టీమ్‌లో ఒకరికి కలపమంటారా?',
  },
  outOfArea: {
    en: "We're only in Bengaluru for now. I'm sorry I can't help with this one.",
    hi: 'माफ़ कीजिए, अभी हम सिर्फ़ बेंगलुरु में हैं, इसलिए यह बुकिंग नहीं हो पाएगी।',
    kn: 'ಕ್ಷಮಿಸಿ, ಈಗ ನಾವು ಬೆಂಗಳೂರಿನಲ್ಲಿ ಮಾತ್ರ ಇದ್ದೇವೆ, ಇದಕ್ಕೆ ಸಹಾಯ ಮಾಡಲು ಆಗಲ್ಲ.',
    ta: 'மன்னிக்கவும், இப்போ நாங்க பெங்களூரில் மட்டும் இருக்கோம், இதுக்கு உதவ முடியாது.',
    te: 'క్షమించండి, ప్రస్తుతం మేము బెంగళూరులో మాత్రమే ఉన్నాం, దీనికి సహాయం చేయలేను.',
  },
  noDiscount: {
    en: (p) => `I'm sorry, I can't give a discount. The lowest is ${p.name} at ${p.price}.`,
    hi: (p) => `माफ़ कीजिए, डिस्काउंट नहीं मिल सकता। सबसे कम ${p.name} है, ${p.price}।`,
    kn: (p) => `ಕ್ಷಮಿಸಿ, ಡಿಸ್ಕೌಂಟ್ ಕೊಡಲು ಆಗಲ್ಲ. ಕಡಿಮೆ ಬೆಲೆಯದು ${p.name}, ${p.price}.`,
    ta: (p) => `மன்னிக்கவும், தள்ளுபடி தர முடியாது. குறைஞ்ச விலை ${p.name}, ${p.price}.`,
    te: (p) => `క్షమించండి, డిస్కౌంట్ ఇవ్వలేను. తక్కువ ధర ${p.name}, ${p.price}.`,
  },
  locationAgain: {
    en: 'Tap Share location again on your screen.',
    hi: 'स्क्रीन पर फिर से Share location दबाइए।',
    kn: 'ಸ್ಕ್ರೀನ್‌ನಲ್ಲಿ ಮತ್ತೆ Share location ಒತ್ತಿ.',
    ta: 'ஸ்கிரீன்ல மறுபடி Share location அழுத்துங்க.',
    te: 'స్క్రీన్‌పై మళ్ళీ Share location నొక్కండి.',
  },
  fuelExtra: {
    en: 'The fuel itself is at the pump price, paid to the mechanic.',
    hi: 'पेट्रोल का पैसा पंप के दाम पर, सीधे मैकेनिक को देना होगा।',
  },
  checkExtra: {
    en: 'The repair price is agreed with you on the spot, before any work starts.',
    hi: 'रिपेयर का दाम मौके पर, काम शुरू होने से पहले आपसे तय किया जाएगा।',
  },
  notUnderstood: {
    en: 'Sorry, I didn\'t catch that. You can ask how long it will take, cancel, or ask about a refund.',
    hi: 'माफ़ कीजिए, समझ नहीं आया। आप पूछ सकते हैं कितना समय लगेगा, कैंसिल करना है, या रिफंड के बारे में।',
    kn: 'ಕ್ಷಮಿಸಿ, ಅರ್ಥ ಆಗಲಿಲ್ಲ. ಎಷ್ಟು ಹೊತ್ತು ಆಗುತ್ತೆ, ಕ್ಯಾನ್ಸಲ್, ಅಥವಾ ರಿಫಂಡ್ ಬಗ್ಗೆ ಕೇಳಬಹುದು.',
    ta: 'மன்னிக்கவும், புரியலை. எவ்வளவு நேரம் ஆகும், கேன்சல், இல்ல ரீஃபண்ட் பத்தி கேட்கலாம்.',
    te: 'క్షమించండి, అర్థం కాలేదు. ఎంత సమయం పడుతుంది, క్యాన్సిల్, లేదా రీఫండ్ గురించి అడగవచ్చు.',
  },
  sayAgainPlease: {
    en: 'Sorry, could you say that again?',
    hi: 'माफ़ कीजिए, एक बार फिर से बताइए?',
    kn: 'ಕ್ಷಮಿಸಿ, ಇನ್ನೊಮ್ಮೆ ಹೇಳ್ತೀರಾ?',
    ta: 'மன்னிக்கவும், இன்னொரு தடவை சொல்றீங்களா?',
    te: 'క్షమించండి, ఇంకోసారి చెప్తారా?',
  },
  offerPerson: {
    en: "Sorry, I didn't get that. Shall I connect you to someone from our team?",
    hi: 'माफ़ कीजिए, समझ नहीं आया। क्या आपको हमारी टीम के किसी व्यक्ति से जोड़ दें?',
    kn: 'ಕ್ಷಮಿಸಿ, ಅರ್ಥ ಆಗಲಿಲ್ಲ. ನಮ್ಮ ತಂಡದವರಿಗೆ ಕನೆಕ್ಟ್ ಮಾಡಲಾ?',
    ta: 'மன்னிக்கவும், புரியலை. எங்க குழுவில் ஒருவரிடம் இணைக்கட்டுமா?',
    te: 'క్షమించండి, అర్థం కాలేదు. మా టీమ్‌లో ఒకరికి కలపమంటారా?',
  },
  areYouThere: {
    en: 'Are you still there?',
    hi: 'क्या आप लाइन पर हैं?',
    kn: 'ನೀವು ಲೈನ್‌ನಲ್ಲಿ ಇದ್ದೀರಾ?',
    ta: 'லைன்ல இருக்கீங்களா?',
    te: 'మీరు లైన్‌లో ఉన్నారా?',
  },
  stillHere: {
    en: "I'm still here. Take your time.",
    hi: 'मैं यहीं हूँ। आराम से बताइए।',
    kn: 'ನಾನು ಇಲ್ಲೇ ಇದ್ದೇನೆ. ನಿಧಾನವಾಗಿ ಹೇಳಿ.',
    ta: 'நான் இங்கேயே இருக்கேன். நிதானமா சொல்லுங்க.',
    te: 'నేను ఇక్కడే ఉన్నాను. నెమ్మదిగా చెప్పండి.',
  },
  silenceEnd: {
    en: "I'll end the call now. Your booking stays as it is on your screen. Call us any time.",
    hi: 'कॉल अब खत्म की जा रही है। आपकी बुकिंग स्क्रीन पर वैसी ही रहेगी। कभी भी कॉल करें।',
    kn: 'ಈಗ ಕಾಲ್ ಮುಗಿಸುತ್ತಿದ್ದೇನೆ. ನಿಮ್ಮ ಬುಕಿಂಗ್ ಸ್ಕ್ರೀನ್‌ನಲ್ಲಿ ಹಾಗೆಯೇ ಇರುತ್ತದೆ. ಯಾವಾಗ ಬೇಕಾದರೂ ಕಾಲ್ ಮಾಡಿ.',
    ta: 'இப்போ காலை முடிக்கிறேன். உங்க புக்கிங் ஸ்கிரீன்ல அப்படியே இருக்கும். எப்போ வேணாலும் கால் பண்ணுங்க.',
    te: 'ఇప్పుడు కాల్ ముగిస్తున్నాను. మీ బుకింగ్ స్క్రీన్‌పై అలాగే ఉంటుంది. ఎప్పుడైనా కాల్ చేయండి.',
  },
  wentWrong: {
    en: 'Sorry, something went wrong on our side. Let me connect you to someone from our team.',
    hi: 'माफ़ कीजिए, हमारी तरफ़ कुछ गड़बड़ हो गई। आपको हमारी टीम से जोड़ा जा रहा है।',
    kn: 'ಕ್ಷಮಿಸಿ, ನಮ್ಮ ಕಡೆ ಏನೋ ತೊಂದರೆ ಆಯ್ತು. ನಿಮ್ಮನ್ನು ನಮ್ಮ ತಂಡದವರಿಗೆ ಕನೆಕ್ಟ್ ಮಾಡುತ್ತೇನೆ.',
    ta: 'மன்னிக்கவும், எங்க பக்கம் ஏதோ தப்பாயிடுச்சு. உங்களை எங்க குழுவில் ஒருவரிடம் இணைக்கிறேன்.',
    te: 'క్షమించండి, మా వైపు ఏదో పొరపాటు జరిగింది. మిమ్మల్ని మా టీమ్‌లో ఒకరికి కలుపుతున్నాను.',
  },
  noBooking: {
    en: "Sorry, I can't find your booking right now. Let me connect you to someone from our team.",
    hi: 'माफ़ कीजिए, अभी आपकी बुकिंग नहीं मिल रही। आपको हमारी टीम से जोड़ा जा रहा है।',
    kn: 'ಕ್ಷಮಿಸಿ, ಈಗ ನಿಮ್ಮ ಬುಕಿಂಗ್ ಸಿಗುತ್ತಿಲ್ಲ. ನಿಮ್ಮನ್ನು ನಮ್ಮ ತಂಡದವರಿಗೆ ಕನೆಕ್ಟ್ ಮಾಡುತ್ತೇನೆ.',
    ta: 'மன்னிக்கவும், இப்போ உங்க புக்கிங் கிடைக்கலை. உங்களை எங்க குழுவில் ஒருவரிடம் இணைக்கிறேன்.',
    te: 'క్షమించండి, ఇప్పుడు మీ బుకింగ్ దొరకట్లేదు. మిమ్మల్ని మా టీమ్‌లో ఒకరికి కలుపుతున్నాను.',
  },
  noProblem: {
    en: 'No problem.',
    hi: 'कोई बात नहीं।',
    kn: 'ಪರವಾಗಿಲ್ಲ.',
    ta: 'பரவாயில்லை.',
    te: 'పర్వాలేదు.',
  },
  cutOff: {
    en: 'We got cut off for a moment.',
    hi: 'कॉल एक पल के लिए कट गई थी।',
    kn: 'ಕಾಲ್ ಸ್ವಲ್ಪ ಕಟ್ ಆಗಿತ್ತು.',
    ta: 'கால் கொஞ்சம் கட் ஆயிடுச்சு.',
    te: 'కాల్ ఒక్క క్షణం కట్ అయింది.',
  },
};

/* ---------- reading the options (section 3) ---------- */

const BATTERY_FIRST = {
  en: (b, p, y) => `${b} ${p} with a ${y}-year warranty`,
  hi: (b, p, y) => `${b} ${p}, ${y} साल की वारंटी`,
  kn: (b, p, y) => `${b} ${p}, ${y} ವರ್ಷ ವಾರಂಟಿ`,
  ta: (b, p, y) => `${b} ${p}, ${y} வருட வாரண்டி`,
  te: (b, p, y) => `${b} ${p}, ${y} సంవత్సరాల వారంటీ`,
};
const BATTERY_NEXT = {
  en: (b, p, y) => `${b} ${p} with ${y} years`,
  hi: (b, p, y) => `${b} ${p}, ${y} साल`,
  kn: (b, p, y) => `${b} ${p}, ${y} ವರ್ಷ`,
  ta: (b, p, y) => `${b} ${p}, ${y} வருடம்`,
  te: (b, p, y) => `${b} ${p}, ${y} సంవత్సరాలు`,
};
const BATTERY_TAIL = {
  en: (c) => `That's after ${c} off for your old battery, and fitting is included.`,
  hi: (c) => `यह पुरानी बैटरी के ${c} कम करके है, और फिटिंग शामिल है।`,
  kn: (c) => `ಹಳೆ ಬ್ಯಾಟರಿಗೆ ${c} ಕಡಿಮೆ ಮಾಡಿದ ಮೇಲೆ, ಫಿಟ್ಟಿಂಗ್ ಸೇರಿ.`,
  ta: (c) => `பழைய பேட்டரிக்கு ${c} குறைச்ச பிறகு, ஃபிட்டிங் சேர்த்து.`,
  te: (c) => `పాత బ్యాటరీకి ${c} తగ్గించిన తర్వాత, ఫిట్టింగ్‌తో కలిపి.`,
};
const BREAKDOWN_ONE = {
  en: (n, p, f) => `${n} is ${p}. You pay the ${f} visit fee now.`,
  hi: (n, p, f) => `${n} ${p} का है। अभी सिर्फ़ ${f} विज़िट फ़ीस देनी है।`,
  kn: (n, p, f) => `${n} ${p}. ಈಗ ${f} ವಿಸಿಟ್ ಫೀ ಮಾತ್ರ ಕಟ್ಟಬೇಕು.`,
  ta: (n, p, f) => `${n} ${p}. இப்போ ${f} விசிட் கட்டணம் மட்டும் கட்டணும்.`,
  te: (n, p, f) => `${n} ${p}. ఇప్పుడు ${f} విజిట్ ఫీజు మాత్రమే కట్టాలి.`,
};
const BREAKDOWN_CHECK = {
  en: (f) => `A mechanic will check it on the spot. You pay the ${f} visit fee now.`,
  hi: (f) => `मैकेनिक मौके पर देखेंगे। अभी सिर्फ़ ${f} विज़िट फ़ीस देनी है।`,
  kn: (f) => `ಮೆಕ್ಯಾನಿಕ್ ಸ್ಥಳದಲ್ಲೇ ನೋಡುತ್ತಾರೆ. ಈಗ ${f} ವಿಸಿಟ್ ಫೀ ಮಾತ್ರ ಕಟ್ಟಬೇಕು.`,
  ta: (f) => `மெக்கானிக் இடத்திலேயே பார்ப்பாங்க. இப்போ ${f} விசிட் கட்டணம் மட்டும் கட்டணும்.`,
  te: (f) => `మెకానిక్ అక్కడే చూస్తారు. ఇప్పుడు ${f} విజిట్ ఫీజు మాత్రమే కట్టాలి.`,
};

const pick = (table, lang) => table[lang] || table.en;

/** The spoken price of an option: the total, or the visit fee when there is no fixed price. */
const optionPrice = (o) => rupees(o.totalPaise != null ? o.totalPaise : o.payNowPaise);

function readOptionsIn(lang, job) {
  const options = job.options || [];
  if (job.service === 'battery') {
    const parts = options.map((o, i) => {
      const fn = i === 0 ? pick(BATTERY_FIRST, lang) : pick(BATTERY_NEXT, lang);
      const s = fn(o.brand || optionName(o), optionPrice(o), o.warrantyYears);
      return i === options.length - 1 && i > 0 ? `${OR[lang] || OR.en} ${s}` : s;
    });
    const credit = rupees(services.services.battery.oldBatteryCreditPaise);
    return `${parts.join(', ')}. ${pick(BATTERY_TAIL, lang)(credit)} ${textOf(lang, 'whichOne')}`;
  }
  if (job.service === 'breakdown' || options.length === 1) {
    const o = options[0];
    const fee = rupees(o.payNowPaise != null ? o.payNowPaise : services.visitFeePaise);
    let s;
    if (o.id === 'bd-check' || o.totalPaise == null) s = pick(BREAKDOWN_CHECK, lang)(fee);
    else s = pick(BREAKDOWN_ONE, lang)(optionName(o), optionPrice(o), fee);
    if (o.id === 'bd-fuel') s += ` ${textOf(lang, 'fuelExtra')}`;
    if (o.id === 'bd-check') s += ` ${textOf(lang, 'checkExtra')}`;
    return `${s} ${textOf(lang, 'shallIBook')}`;
  }
  // Wash: "Foam wash ₹299, about 30 minutes. Inside and outside ₹499, about an hour. Or deep clean ₹1,299, two and a half hours. Which one?"
  const dur = pick(DURATION, lang);
  const parts = options.map((o, i) => {
    const m = optionMinutes(o);
    const s = `${optionName(o)} ${optionPrice(o)}${m ? `, ${dur(m)}` : ''}`;
    if (i === options.length - 1 && i > 0) {
      const or = OR[lang] || OR.en;
      return `${lang === 'en' ? 'Or' : or} ${lang === 'en' ? s.charAt(0).toLowerCase() + s.slice(1) : s}`;
    }
    return s;
  });
  const stop = lang === 'hi' ? '।' : '.';
  return `${parts.join(`${stop} `)}${stop} ${textOf(lang, 'whichOne')}`;
}

/** Every option in one turn, in the caller's language and in English. */
function readOptions(lang, job) {
  return { text: readOptionsIn(lang, job), en: readOptionsIn('en', job) };
}

/* ---------- lookups ---------- */

function textOf(lang, key, params = {}) {
  const entry = L[key];
  if (!entry) throw new Error(`No phrase ${key}`);
  const v = entry[lang] !== undefined ? entry[lang] : entry.en;
  return typeof v === 'function' ? v(params) : v;
}

/** One line: { text, en }. */
function line(lang, key, params = {}) {
  const l = LANGS.includes(lang) ? lang : 'en';
  return { text: textOf(l, key, params), en: textOf('en', key, params) };
}

const has = (key, lang) => Boolean(L[key] && L[key][lang] !== undefined);

module.exports = { line, has, rupees, optionName, optionPrice, readOptions, joinOr, serviceWord, LANGS, PHRASES: L };
