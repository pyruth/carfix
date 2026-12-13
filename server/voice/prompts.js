'use strict';

/**
 * Everything the V2 voice agent says, in English, Hindi, Kannada, Tamil and
 * Telugu, as one table of prompt ids.
 *
 * Every price, time, fee and promise the caller hears is one of these
 * templates, filled by code from the app's answers (paise and UTC). The model
 * never writes them: the only words it may add are a short follow-up question
 * and a short label for a symptom, and both must pass `modelSafe` first.
 *
 * English is the reference. The other four are careful drafts that still need
 * a native speaker's check before they are recorded into the phrase cache.
 *
 * A prompt is cacheable when it has no {placeholders}: the same audio can then
 * be reused on every call.
 */

const pricing = require('../pricing');

const LANGS = ['en', 'hi', 'kn', 'ta', 'te'];

/* eslint-disable max-len */
const PROMPTS = {
  /* ---------- fillers: said while the caller waits for a reply (call-conductor's gap fill) ---------- */
  filler_1: {
    en: "Okay, one moment.",
    hi: "ठीक है, एक पल।",
    kn: "ಸರಿ, ಒಂದು ನಿಮಿಷ.",
    ta: "சரி, ஒரு நிமிஷம்.",
    te: "సరే, ఒక్క నిమిషం.",
  },
  filler_2: {
    en: "Got it, let me check.",
    hi: "समझ गई, देखती हूँ।",
    kn: "ಅರ್ಥ ಆಯ್ತು, ನೋಡ್ತೀನಿ.",
    ta: "புரிஞ்சது, பார்க்கிறேன்.",
    te: "అర్థమైంది, చూస్తాను.",
  },
  filler_3: {
    en: "Sure, just a second.",
    hi: "जी, बस एक सेकंड।",
    kn: "ಹಾಂ, ಒಂದು ಸೆಕೆಂಡ್.",
    ta: "சரி, ஒரு செகண்ட்.",
    te: "అలాగే, ఒక్క సెకను.",
  },
  filler_4: {
    en: "Right, give me a moment.",
    hi: "अच्छा, एक मिनट दीजिए।",
    kn: "ಸರಿ, ಸ್ವಲ್ಪ ಇರಿ.",
    ta: "சரி, கொஞ்சம் இருங்க.",
    te: "సరే, కొంచెం ఆగండి.",
  },
  filler_5: {
    en: "Hmm, okay.",
    hi: "हम्म, ठीक है।",
    kn: "ಹ್ಮ್, ಸರಿ.",
    ta: "ம்ம், சரி.",
    te: "హ్మ్, సరే.",
  },
  still_1: {
    en: "Still checking, bear with me.",
    hi: "अभी देख रही हूँ, बस थोड़ा रुकिए।",
    kn: "ಇನ್ನೂ ನೋಡ್ತಾ ಇದ್ದೀನಿ, ಸ್ವಲ್ಪ ಇರಿ.",
    ta: "இன்னும் பார்க்கிறேன், கொஞ்சம் இருங்க.",
    te: "ఇంకా చూస్తున్నాను, కొంచెం ఆగండి.",
  },
  still_2: {
    en: "Almost there.",
    hi: "बस हो गया।",
    kn: "ಬಹುತೇಕ ಆಯ್ತು.",
    ta: "கிட்டத்தட்ட முடிஞ்சது.",
    te: "దాదాపు అయిపోయింది.",
  },
  still_3: {
    en: "Just a few more seconds.",
    hi: "बस कुछ ही सेकंड।",
    kn: "ಇನ್ನು ಕೆಲವೇ ಸೆಕೆಂಡ್.",
    ta: "இன்னும் சில செகண்ட்.",
    te: "ఇంకొన్ని సెకన్లు.",
  },
  /* ---------- opening, problem, car and year ---------- */
  greeting: {
    en: "Welcome to CarFix. We're currently available only in Bengaluru. I'm an automated assistant. What's the problem with your car?",
    hi: 'CarFix में आपका स्वागत है। अभी हमारी सेवा सिर्फ़ बेंगलुरु में उपलब्ध है। मैं एक ऑटोमेटेड असिस्टेंट हूँ। आपकी गाड़ी में क्या दिक्कत है?',
    kn: 'CarFix ಗೆ ಸ್ವಾಗತ. ಸದ್ಯ ನಮ್ಮ ಸೇವೆ ಬೆಂಗಳೂರಿನಲ್ಲಿ ಮಾತ್ರ ಲಭ್ಯವಿದೆ. ನಾನು ಸ್ವಯಂಚಾಲಿತ ಸಹಾಯಕ. ನಿಮ್ಮ ಕಾರಿನಲ್ಲಿ ಏನು ಸಮಸ್ಯೆ?',
    ta: 'CarFix-க்கு வரவேற்கிறோம். எங்கள் சேவை இப்போது பெங்களூருவில் மட்டும் உள்ளது. நான் ஒரு தானியங்கி உதவியாளர். உங்கள் காரில் என்ன பிரச்சனை?',
    te: 'CarFix కి స్వాగతం. ప్రస్తుతం మా సేవ బెంగళూరులో మాత్రమే అందుబాటులో ఉంది. నేను ఆటోమేటెడ్ అసిస్టెంట్‌ని. మీ కారులో సమస్య ఏమిటి?',
  },
  ask_problem: {
    en: "What's the problem with your car?",
    hi: 'आपकी गाड़ी में क्या दिक्कत है?',
    kn: 'ನಿಮ್ಮ ಕಾರಿನಲ್ಲಿ ಏನು ಸಮಸ್ಯೆ?',
    ta: 'உங்கள் காரில் என்ன பிரச்சனை?',
    te: 'మీ కారులో సమస్య ఏమిటి?',
  },
  ask_problem_again: {
    en: "Sorry, I didn't catch that. What's happening with the car? For example, a noise, a warning light, or it won't start.",
    hi: 'माफ़ कीजिए, मैं समझ नहीं पाई। गाड़ी में क्या हो रहा है? जैसे कोई आवाज़, कोई लाइट जल रही है, या गाड़ी स्टार्ट नहीं हो रही।',
    kn: 'ಕ್ಷಮಿಸಿ, ನನಗೆ ಅರ್ಥವಾಗಲಿಲ್ಲ. ಕಾರಿನಲ್ಲಿ ಏನಾಗುತ್ತಿದೆ? ಉದಾಹರಣೆಗೆ ಏನಾದರೂ ಶಬ್ದ, ಎಚ್ಚರಿಕೆ ಲೈಟ್, ಅಥವಾ ಕಾರು ಸ್ಟಾರ್ಟ್ ಆಗುತ್ತಿಲ್ಲ.',
    ta: 'மன்னிக்கவும், எனக்குப் புரியவில்லை. காரில் என்ன ஆகுது? உதாரணமாக ஏதாவது சத்தம், எச்சரிக்கை லைட், அல்லது கார் ஸ்டார்ட் ஆகவில்லை.',
    te: 'క్షమించండి, నాకు అర్థం కాలేదు. కారుకి ఏమవుతోంది? ఉదాహరణకు ఏదైనా శబ్దం, హెచ్చరిక లైట్, లేదా కారు స్టార్ట్ అవ్వడం లేదు.',
  },
  ask_problem_next: {
    en: "Got it. And what's the problem with the car?",
    hi: 'ठीक है। और गाड़ी में क्या दिक्कत है?',
    kn: 'ಸರಿ. ಕಾರಿನಲ್ಲಿ ಏನು ಸಮಸ್ಯೆ ಇದೆ?',
    ta: 'சரி. காரில் என்ன பிரச்சனை?',
    te: 'సరే. కారుకి ఏం సమస్య?',
  },
  ask_help: {
    en: 'Sure. What can I help you with?',
    hi: 'ज़रूर। बताइए, मैं क्या मदद कर सकती हूँ?',
    kn: 'ಖಂಡಿತ. ಹೇಳಿ, ನಾನು ಏನು ಸಹಾಯ ಮಾಡಲಿ?',
    ta: 'சரி. சொல்லுங்க, நான் என்ன உதவி செய்யணும்?',
    te: 'తప్పకుండా. చెప్పండి, నేను ఏం సహాయం చేయాలి?',
  },
  ask_car_year: {
    en: 'Which car is it, and which year?',
    hi: 'कौन सी गाड़ी है, और किस साल की?',
    kn: 'ಯಾವ ಕಾರು, ಮತ್ತು ಯಾವ ವರ್ಷದ್ದು?',
    ta: 'எந்த கார், எந்த வருட மாடல்?',
    te: 'ఏ కారు, ఏ సంవత్సరం మోడల్?',
  },
  ask_car: {
    en: 'Which car is it?',
    hi: 'कौन सी गाड़ी है?',
    kn: 'ಯಾವ ಕಾರು?',
    ta: 'எந்த கார்?',
    te: 'ఏ కారు?',
  },
  ask_year: {
    en: 'And which year is your {car}?',
    hi: 'और आपकी {car} किस साल की है?',
    kn: 'ನಿಮ್ಮ {car} ಯಾವ ವರ್ಷದ್ದು?',
    ta: 'உங்க {car} எந்த வருட மாடல்?',
    te: 'మీ {car} ఏ సంవత్సరం మోడల్?',
  },
  ask_year_again: {
    en: 'Sorry, I need the year your {car} was made. Which year is it?',
    hi: 'माफ़ कीजिए, मुझे आपकी {car} का साल चाहिए। किस साल की है?',
    kn: 'ಕ್ಷಮಿಸಿ, ನಿಮ್ಮ {car} ಯಾವ ವರ್ಷದ್ದು ಎಂದು ಬೇಕು. ಯಾವ ವರ್ಷ?',
    ta: 'மன்னிக்கவும், உங்க {car} எந்த வருடம் என்று தெரியணும். எந்த வருடம்?',
    te: 'క్షమించండి, మీ {car} ఏ సంవత్సరంది అని కావాలి. ఏ సంవత్సరం?',
  },
  readback: {
    en: 'A {year} {car}, and {jobs}. Is that right?',
    hi: '{year} मॉडल {car}, और {jobs}। क्या यह सही है?',
    kn: '{year} ಮಾಡೆಲ್ {car}, ಮತ್ತು {jobs}. ಇದು ಸರಿಯೇ?',
    ta: '{year} மாடல் {car}, அப்புறம் {jobs}. இது சரியா?',
    te: '{year} మోడల్ {car}, ఇంకా {jobs}. ఇది సరేనా?',
  },
  ask_what_change: {
    en: 'Sorry about that. What should I change: the car, the year, or the problem?',
    hi: 'माफ़ कीजिए। क्या बदलना है: गाड़ी, साल, या दिक्कत?',
    kn: 'ಕ್ಷಮಿಸಿ. ಏನು ಬದಲಾಯಿಸಬೇಕು: ಕಾರು, ವರ್ಷ, ಅಥವಾ ಸಮಸ್ಯೆ?',
    ta: 'மன்னிக்கவும். எதை மாத்தணும்: கார், வருடம், அல்லது பிரச்சனை?',
    te: 'క్షమించండి. ఏది మార్చాలి: కారు, సంవత్సరం, లేదా సమస్య?',
  },
  updated: {
    en: 'Okay, updated.',
    hi: 'ठीक है, बदल दिया।',
    kn: 'ಸರಿ, ಬದಲಾಯಿಸಿದ್ದೇನೆ.',
    ta: 'சரி, மாத்திட்டேன்.',
    te: 'సరే, మార్చాను.',
  },

  /* ---------- the quotation ---------- */
  price_after_car: {
    en: "I'll give you the price as soon as I know the car and year.",
    hi: 'गाड़ी और साल पता चलते ही मैं आपको कीमत बता दूँगी।',
    kn: 'ಕಾರು ಮತ್ತು ವರ್ಷ ಗೊತ್ತಾದ ತಕ್ಷಣ ಬೆಲೆ ಹೇಳುತ್ತೇನೆ.',
    ta: 'கார் மற்றும் வருடம் தெரிந்தவுடன் விலையைச் சொல்கிறேன்.',
    te: 'కారు, సంవత్సరం తెలిసిన వెంటనే ధర చెబుతాను.',
  },
  price_after_readback: {
    en: "I'll give you the price as soon as you confirm these details.",
    hi: 'आप ये जानकारी पक्की कर दें, फिर मैं तुरंत कीमत बताती हूँ।',
    kn: 'ಈ ವಿವರಗಳನ್ನು ನೀವು ಖಚಿತಪಡಿಸಿದ ತಕ್ಷಣ ಬೆಲೆ ಹೇಳುತ್ತೇನೆ.',
    ta: 'இந்த விவரங்களை நீங்க உறுதி செய்தவுடன் விலையைச் சொல்கிறேன்.',
    te: 'ఈ వివరాలు మీరు నిర్ధారించిన వెంటనే ధర చెబుతాను.',
  },
  quote_fixed_one: {
    en: 'For a {year} {car}, {job} is about {price} rupees: parts {parts}, labour {labour}.',
    hi: '{year} मॉडल {car} के लिए {job} का खर्च लगभग {price} रुपये है: पार्ट्स {parts}, लेबर {labour}।',
    kn: '{year} ಮಾಡೆಲ್ {car} ಗೆ {job} ಸುಮಾರು {price} ರೂಪಾಯಿ: ಪಾರ್ಟ್ಸ್ {parts}, ಲೇಬರ್ {labour}.',
    ta: '{year} மாடல் {car}-க்கு {job} சுமார் {price} ரூபாய்: பார்ட்ஸ் {parts}, லேபர் {labour}.',
    te: '{year} మోడల్ {car} కి {job} సుమారు {price} రూపాయలు: పార్ట్స్ {parts}, లేబర్ {labour}.',
  },
  quote_inspect_one: {
    en: 'A mechanic needs to check this first. The visit fee is {fee} rupees, and repairs like this usually cost between {low} and {high}. You get the exact price before any work.',
    hi: 'इसे पहले मैकेनिक को देखना होगा। विज़िट फ़ीस {fee} रुपये है, और ऐसी मरम्मत आमतौर पर {low} से {high} रुपये तक होती है। कोई भी काम शुरू होने से पहले आपको सही कीमत बताई जाएगी।',
    kn: 'ಇದನ್ನು ಮೊದಲು ಮೆಕ್ಯಾನಿಕ್ ಪರಿಶೀಲಿಸಬೇಕು. ಭೇಟಿ ಶುಲ್ಕ {fee} ರೂಪಾಯಿ, ಮತ್ತು ಇಂತಹ ರಿಪೇರಿಗೆ ಸಾಮಾನ್ಯವಾಗಿ {low} ರಿಂದ {high} ರೂಪಾಯಿ ಆಗುತ್ತದೆ. ಯಾವುದೇ ಕೆಲಸಕ್ಕೆ ಮುಂಚೆ ನಿಖರ ಬೆಲೆ ತಿಳಿಸುತ್ತಾರೆ.',
    ta: 'இதை முதலில் மெக்கானிக் பார்க்க வேண்டும். வருகைக் கட்டணம் {fee} ரூபாய், இது போன்ற ரிப்பேருக்கு பொதுவாக {low} முதல் {high} ரூபாய் வரை ஆகும். எந்த வேலைக்கும் முன் சரியான விலையைச் சொல்வார்கள்.',
    te: 'దీన్ని ముందు మెకానిక్ చూడాలి. విజిట్ ఫీజు {fee} రూపాయలు, ఇలాంటి రిపేర్లకు సాధారణంగా {low} నుండి {high} రూపాయల వరకు అవుతుంది. ఏ పని మొదలుపెట్టే ముందు సరైన ధర చెబుతారు.',
  },
  quote_intro: {
    en: 'Here is the estimate for your {year} {car}.',
    hi: 'आपकी {year} मॉडल {car} का अनुमान यह है।',
    kn: 'ನಿಮ್ಮ {year} ಮಾಡೆಲ್ {car} ಗೆ ಅಂದಾಜು ಹೀಗಿದೆ.',
    ta: 'உங்க {year} மாடல் {car}-க்கான மதிப்பீடு இது.',
    te: 'మీ {year} మోడల్ {car} కి అంచనా ఇది.',
  },
  quote_line_fixed: {
    en: '{job} is about {price} rupees: parts {parts}, labour {labour}.',
    hi: '{job}: लगभग {price} रुपये, पार्ट्स {parts}, लेबर {labour}।',
    kn: '{job}: ಸುಮಾರು {price} ರೂಪಾಯಿ, ಪಾರ್ಟ್ಸ್ {parts}, ಲೇಬರ್ {labour}.',
    ta: '{job}: சுமார் {price} ரூபாய், பார்ட்ஸ் {parts}, லேபர் {labour}.',
    te: '{job}: సుమారు {price} రూపాయలు, పార్ట్స్ {parts}, లేబర్ {labour}.',
  },
  quote_line_inspect: {
    en: '{job} needs a mechanic to check it first; repairs like this usually cost between {low} and {high} rupees.',
    hi: '{job} के लिए पहले मैकेनिक को देखना होगा; ऐसी मरम्मत आमतौर पर {low} से {high} रुपये तक होती है।',
    kn: '{job} ಅನ್ನು ಮೊದಲು ಮೆಕ್ಯಾನಿಕ್ ಪರಿಶೀಲಿಸಬೇಕು; ಇಂತಹ ರಿಪೇರಿಗೆ ಸಾಮಾನ್ಯವಾಗಿ {low} ರಿಂದ {high} ರೂಪಾಯಿ ಆಗುತ್ತದೆ.',
    ta: '{job}-ஐ முதலில் மெக்கானிக் பார்க்க வேண்டும்; இது போன்ற ரிப்பேருக்கு பொதுவாக {low} முதல் {high} ரூபாய் வரை ஆகும்.',
    te: '{job} ని ముందు మెకానిక్ చూడాలి; ఇలాంటి రిపేర్లకు సాధారణంగా {low} నుండి {high} రూపాయల వరకు అవుతుంది.',
  },
  quote_visit_fee: {
    en: 'The visit fee for the check is {fee} rupees.',
    hi: 'जाँच के लिए विज़िट फ़ीस {fee} रुपये है।',
    kn: 'ಪರಿಶೀಲನೆಯ ಭೇಟಿ ಶುಲ್ಕ {fee} ರೂಪಾಯಿ.',
    ta: 'பரிசோதனைக்கான வருகைக் கட்டணம் {fee} ரூபாய்.',
    te: 'చెకప్ కోసం విజిట్ ఫీజు {fee} రూపాయలు.',
  },
  quote_total: {
    en: 'The total is about {total} rupees.',
    hi: 'कुल मिलाकर लगभग {total} रुपये।',
    kn: 'ಒಟ್ಟು ಸುಮಾರು {total} ರೂಪಾಯಿ.',
    ta: 'மொத்தம் சுமார் {total} ரூபாய்.',
    te: 'మొత్తం సుమారు {total} రూపాయలు.',
  },
  // A quotation with fixed jobs and a job that needs a check: the price table's
  // total covers the fixed jobs only, so the visit fee is said beside it.
  quote_total_mixed: {
    en: 'The fixed jobs come to about {total} rupees, and the visit fee for the check is {fee} rupees.',
    hi: 'तय कामों का कुल लगभग {total} रुपये है, और जाँच की विज़िट फ़ीस {fee} रुपये है।',
    kn: 'ನಿಗದಿತ ಕೆಲಸಗಳಿಗೆ ಒಟ್ಟು ಸುಮಾರು {total} ರೂಪಾಯಿ, ಮತ್ತು ಪರಿಶೀಲನೆಯ ಭೇಟಿ ಶುಲ್ಕ {fee} ರೂಪಾಯಿ.',
    ta: 'நிலையான வேலைகளுக்கு மொத்தம் சுமார் {total} ரூபாய், பரிசோதனைக்கான வருகைக் கட்டணம் {fee} ரூபாய்.',
    te: 'స్థిర ధర పనులకు మొత్తం సుమారు {total} రూపాయలు, చెకప్ కోసం విజిట్ ఫీజు {fee} రూపాయలు.',
  },
  estimate_note: {
    en: 'This is an estimate. The mechanic confirms the price before starting.',
    hi: 'यह एक अनुमान है। काम शुरू करने से पहले मैकेनिक कीमत पक्की करेंगे।',
    kn: 'ಇದು ಅಂದಾಜು. ಕೆಲಸ ಶುರು ಮಾಡುವ ಮುಂಚೆ ಮೆಕ್ಯಾನಿಕ್ ಬೆಲೆಯನ್ನು ಖಚಿತಪಡಿಸುತ್ತಾರೆ.',
    ta: 'இது ஒரு மதிப்பீடு. வேலையை ஆரம்பிக்கும் முன் மெக்கானிக் விலையை உறுதி செய்வார்.',
    te: 'ఇది అంచనా మాత్రమే. పని మొదలుపెట్టే ముందు మెకానిక్ ధరను నిర్ధారిస్తారు.',
  },
  ask_link: {
    en: 'Shall I send the booking link to your WhatsApp?',
    hi: 'क्या मैं बुकिंग लिंक आपके WhatsApp पर भेज दूँ?',
    kn: 'ಬುಕಿಂಗ್ ಲಿಂಕ್ ಅನ್ನು ನಿಮ್ಮ WhatsApp ಗೆ ಕಳುಹಿಸಲೇ?',
    ta: 'புக்கிங் லிங்கை உங்க WhatsApp-க்கு அனுப்பட்டுமா?',
    te: 'బుకింగ్ లింక్‌ని మీ WhatsApp కి పంపమంటారా?',
  },
  link_sent: {
    en: 'Sent. Open it to pick a time and pay by UPI.',
    hi: 'भेज दिया। उसे खोलकर समय चुनिए और UPI से पेमेंट कीजिए।',
    kn: 'ಕಳುಹಿಸಿದ್ದೇನೆ. ಅದನ್ನು ತೆರೆದು ಸಮಯ ಆಯ್ಕೆ ಮಾಡಿ, UPI ಮೂಲಕ ಪಾವತಿಸಿ.',
    ta: 'அனுப்பிவிட்டேன். அதைத் திறந்து நேரத்தைத் தேர்வு செய்து, UPI-ல் பணம் செலுத்துங்க.',
    te: 'పంపాను. దాన్ని తెరిచి సమయం ఎంచుకుని, UPI తో చెల్లించండి.',
  },
  link_not_sent: {
    en: "Okay, I won't send anything.",
    hi: 'ठीक है, मैं कुछ नहीं भेजूँगी।',
    kn: 'ಸರಿ, ನಾನು ಏನೂ ಕಳುಹಿಸುವುದಿಲ್ಲ.',
    ta: 'சரி, நான் எதுவும் அனுப்ப மாட்டேன்.',
    te: 'సరే, నేను ఏమీ పంపను.',
  },

  /* ---------- general ---------- */
  anything_else: {
    en: 'Is there anything else I can help you with?',
    hi: 'क्या मैं और किसी बात में आपकी मदद कर सकती हूँ?',
    kn: 'ಇನ್ನೇನಾದರೂ ಸಹಾಯ ಬೇಕೇ?',
    ta: 'வேறு ஏதாவது உதவி வேணுமா?',
    te: 'ఇంకా ఏదైనా సహాయం కావాలా?',
  },
  goodbye: {
    en: 'Thank you for calling CarFix. Goodbye.',
    hi: 'CarFix को कॉल करने के लिए धन्यवाद। नमस्ते।',
    kn: 'CarFix ಗೆ ಕರೆ ಮಾಡಿದ್ದಕ್ಕೆ ಧನ್ಯವಾದ. ನಮಸ್ಕಾರ.',
    ta: 'CarFix-ஐ அழைத்ததற்கு நன்றி. வணக்கம்.',
    te: 'CarFix కి కాల్ చేసినందుకు ధన్యవాదాలు. నమస్కారం.',
  },
  other_city: {
    en: "Sorry, CarFix isn't available there yet. We're only in Bengaluru for now.",
    hi: 'माफ़ कीजिए, CarFix अभी वहाँ उपलब्ध नहीं है। फ़िलहाल हम सिर्फ़ बेंगलुरु में हैं।',
    kn: 'ಕ್ಷಮಿಸಿ, CarFix ಅಲ್ಲಿ ಇನ್ನೂ ಲಭ್ಯವಿಲ್ಲ. ಸದ್ಯ ನಾವು ಬೆಂಗಳೂರಿನಲ್ಲಿ ಮಾತ್ರ ಇದ್ದೇವೆ.',
    ta: 'மன்னிக்கவும், CarFix அங்கே இன்னும் கிடைக்கவில்லை. இப்போதைக்கு நாங்கள் பெங்களூருவில் மட்டும்தான்.',
    te: 'క్షమించండి, CarFix అక్కడ ఇంకా అందుబాటులో లేదు. ప్రస్తుతం మేము బెంగళూరులో మాత్రమే ఉన్నాం.',
  },
  back_on_track: {
    en: 'Great, we can help you in Bengaluru.',
    hi: 'बढ़िया, बेंगलुरु में हम आपकी मदद कर सकते हैं।',
    kn: 'ಒಳ್ಳೆಯದು, ಬೆಂಗಳೂರಿನಲ್ಲಿ ನಾವು ಸಹಾಯ ಮಾಡಬಹುದು.',
    ta: 'நல்லது, பெங்களூருவில் நாங்கள் உதவ முடியும்.',
    te: 'మంచిది, బెంగళూరులో మేము సహాయం చేయగలం.',
  },
  off_topic: {
    en: 'Sorry, I can only help with car repairs and bookings.',
    hi: 'माफ़ कीजिए, मैं सिर्फ़ गाड़ी की रिपेयर और बुकिंग में मदद कर सकती हूँ।',
    kn: 'ಕ್ಷಮಿಸಿ, ನಾನು ಕಾರು ರಿಪೇರಿ ಮತ್ತು ಬುಕಿಂಗ್‌ಗೆ ಮಾತ್ರ ಸಹಾಯ ಮಾಡಬಲ್ಲೆ.',
    ta: 'மன்னிக்கவும், கார் ரிப்பேர் மற்றும் புக்கிங்கில் மட்டும்தான் நான் உதவ முடியும்.',
    te: 'క్షమించండి, నేను కార్ రిపేర్ మరియు బుకింగ్‌లో మాత్రమే సహాయం చేయగలను.',
  },
  sorry_trouble: {
    en: "Sorry for the trouble. I'll keep this quick.",
    hi: 'परेशानी के लिए माफ़ कीजिए। मैं जल्दी करती हूँ।',
    kn: 'ತೊಂದರೆಗಾಗಿ ಕ್ಷಮಿಸಿ. ನಾನು ಬೇಗ ಮುಗಿಸುತ್ತೇನೆ.',
    ta: 'சிரமத்துக்கு மன்னிக்கவும். சீக்கிரம் முடிச்சிடறேன்.',
    te: 'ఇబ్బందికి క్షమించండి. త్వరగా పూర్తి చేస్తాను.',
  },

  /* ---------- approved answers to questions ---------- */
  faq_fee: {
    en: 'The visit fee is {fee} rupees. You pay it by UPI on the booking link.',
    hi: 'विज़िट फ़ीस {fee} रुपये है। इसे आप बुकिंग लिंक पर UPI से देते हैं।',
    kn: 'ಭೇಟಿ ಶುಲ್ಕ {fee} ರೂಪಾಯಿ. ಅದನ್ನು ಬುಕಿಂಗ್ ಲಿಂಕ್‌ನಲ್ಲಿ UPI ಮೂಲಕ ಪಾವತಿಸುತ್ತೀರಿ.',
    ta: 'வருகைக் கட்டணம் {fee} ரூபாய். அதை புக்கிங் லிங்கில் UPI-ல் செலுத்தலாம்.',
    te: 'విజిట్ ఫీజు {fee} రూపాయలు. దాన్ని బుకింగ్ లింక్‌లో UPI తో చెల్లిస్తారు.',
  },
  faq_pay: {
    en: 'You pay by UPI on the booking link. Nothing is charged on this call.',
    hi: 'पेमेंट बुकिंग लिंक पर UPI से होता है। इस कॉल पर कोई पैसा नहीं कटता।',
    kn: 'ಪಾವತಿ ಬುಕಿಂಗ್ ಲಿಂಕ್‌ನಲ್ಲಿ UPI ಮೂಲಕ. ಈ ಕರೆಯಲ್ಲಿ ಯಾವುದೇ ಹಣ ತೆಗೆದುಕೊಳ್ಳುವುದಿಲ್ಲ.',
    ta: 'பணம் புக்கிங் லிங்கில் UPI-ல் செலுத்தலாம். இந்த அழைப்பில் எந்தக் கட்டணமும் இல்லை.',
    te: 'చెల్లింపు బుకింగ్ లింక్‌లో UPI తో. ఈ కాల్‌లో ఎలాంటి డబ్బు తీసుకోము.',
  },
  faq_final: {
    en: 'The price I give is an estimate. The mechanic checks the car and confirms the price before starting, and no work starts without your approval.',
    hi: 'मैं जो कीमत बताती हूँ वह अनुमान है। मैकेनिक गाड़ी देखकर काम से पहले कीमत पक्की करेंगे, और आपकी मंज़ूरी के बिना कोई काम शुरू नहीं होगा।',
    kn: 'ನಾನು ಹೇಳುವ ಬೆಲೆ ಅಂದಾಜು. ಮೆಕ್ಯಾನಿಕ್ ಕಾರು ನೋಡಿ ಕೆಲಸಕ್ಕೆ ಮುಂಚೆ ಬೆಲೆ ಖಚಿತಪಡಿಸುತ್ತಾರೆ, ನಿಮ್ಮ ಒಪ್ಪಿಗೆ ಇಲ್ಲದೆ ಯಾವ ಕೆಲಸವೂ ಶುರುವಾಗುವುದಿಲ್ಲ.',
    ta: 'நான் சொல்லும் விலை ஒரு மதிப்பீடு. மெக்கானிக் காரைப் பார்த்து வேலைக்கு முன் விலையை உறுதி செய்வார், உங்க ஒப்புதல் இல்லாமல் எந்த வேலையும் ஆரம்பிக்காது.',
    te: 'నేను చెప్పే ధర అంచనా మాత్రమే. మెకానిక్ కారు చూసి పని ముందు ధర నిర్ధారిస్తారు, మీ అనుమతి లేకుండా ఏ పనీ మొదలవదు.',
  },
  faq_about: {
    en: "I'm CarFix's automated assistant. I can connect you to a person on our team anytime.",
    hi: 'मैं CarFix की ऑटोमेटेड असिस्टेंट हूँ। आप चाहें तो मैं कभी भी आपको हमारी टीम के किसी व्यक्ति से जोड़ सकती हूँ।',
    kn: 'ನಾನು CarFix ನ ಸ್ವಯಂಚಾಲಿತ ಸಹಾಯಕ. ನೀವು ಬಯಸಿದರೆ ಯಾವಾಗ ಬೇಕಾದರೂ ನಮ್ಮ ತಂಡದ ವ್ಯಕ್ತಿಗೆ ಸಂಪರ್ಕಿಸಬಲ್ಲೆ.',
    ta: 'நான் CarFix-இன் தானியங்கி உதவியாளர். நீங்க விரும்பினால் எப்போது வேண்டுமானாலும் எங்க டீமில் ஒருவருடன் இணைக்க முடியும்.',
    te: 'నేను CarFix ఆటోమేటెడ్ అసిస్టెంట్‌ని. మీరు కోరితే ఎప్పుడైనా మా టీమ్‌లో ఒకరికి కలపగలను.',
  },
  faq_visit: {
    en: 'A mechanic comes to you, checks the car, and confirms the price before starting any work.',
    hi: 'मैकेनिक आपके पास आकर गाड़ी देखेंगे, और कोई भी काम शुरू करने से पहले कीमत पक्की करेंगे।',
    kn: 'ಮೆಕ್ಯಾನಿಕ್ ನಿಮ್ಮ ಬಳಿ ಬಂದು ಕಾರು ಪರಿಶೀಲಿಸಿ, ಯಾವುದೇ ಕೆಲಸಕ್ಕೆ ಮುಂಚೆ ಬೆಲೆ ಖಚಿತಪಡಿಸುತ್ತಾರೆ.',
    ta: 'மெக்கானிக் உங்களிடம் வந்து காரைப் பார்த்து, எந்த வேலைக்கும் முன் விலையை உறுதி செய்வார்.',
    te: 'మెకానిక్ మీ దగ్గరికి వచ్చి కారు చూసి, ఏ పని మొదలుపెట్టే ముందు ధర నిర్ధారిస్తారు.',
  },
  faq_time: {
    en: 'Most doorstep jobs take one to two hours. You pick the visit time on the booking link.',
    hi: 'घर पर होने वाले ज़्यादातर काम एक से दो घंटे में हो जाते हैं। विज़िट का समय आप बुकिंग लिंक पर चुनते हैं।',
    kn: 'ಮನೆ ಬಳಿ ಮಾಡುವ ಹೆಚ್ಚಿನ ಕೆಲಸಗಳಿಗೆ ಒಂದರಿಂದ ಎರಡು ಗಂಟೆ ಬೇಕು. ಭೇಟಿಯ ಸಮಯವನ್ನು ಬುಕಿಂಗ್ ಲಿಂಕ್‌ನಲ್ಲಿ ನೀವೇ ಆಯ್ಕೆ ಮಾಡುತ್ತೀರಿ.',
    ta: 'வீட்டிலேயே செய்யும் பெரும்பாலான வேலைகளுக்கு ஒன்று முதல் இரண்டு மணி நேரம் ஆகும். வருகை நேரத்தை புக்கிங் லிங்கில் நீங்களே தேர்வு செய்யலாம்.',
    te: 'ఇంటి దగ్గర చేసే చాలా పనులకు ఒకటి నుండి రెండు గంటలు పడుతుంది. విజిట్ సమయాన్ని బుకింగ్ లింక్‌లో మీరే ఎంచుకుంటారు.',
  },

  /* ---------- safety and handing over to a person ---------- */
  ask_fire_smoke: {
    en: 'Just to be safe: is there any fire or smoke right now?',
    hi: 'सुरक्षा के लिए पूछ रही हूँ: क्या अभी कहीं आग या धुआँ है?',
    kn: 'ಸುರಕ್ಷತೆಗಾಗಿ ಕೇಳುತ್ತಿದ್ದೇನೆ: ಈಗ ಏನಾದರೂ ಬೆಂಕಿ ಅಥವಾ ಹೊಗೆ ಇದೆಯೇ?',
    ta: 'பாதுகாப்புக்காகக் கேட்கிறேன்: இப்போது ஏதாவது தீ அல்லது புகை இருக்கிறதா?',
    te: 'భద్రత కోసం అడుగుతున్నాను: ఇప్పుడు ఏమైనా మంటలు లేదా పొగ ఉన్నాయా?',
  },
  carry_on: {
    en: 'Okay, good.',
    hi: 'ठीक है, अच्छा है।',
    kn: 'ಸರಿ, ಒಳ್ಳೆಯದು.',
    ta: 'சரி, நல்லது.',
    te: 'సరే, మంచిది.',
  },
  safety: {
    en: 'If anyone is hurt, or there is fire or smoke, move away from the car and call 112 now.',
    hi: 'अगर कोई घायल है, या आग या धुआँ है, तो गाड़ी से दूर हट जाइए और अभी 112 पर कॉल कीजिए।',
    kn: 'ಯಾರಿಗಾದರೂ ಗಾಯವಾಗಿದ್ದರೆ, ಅಥವಾ ಬೆಂಕಿ ಅಥವಾ ಹೊಗೆ ಇದ್ದರೆ, ಕಾರಿನಿಂದ ದೂರ ಹೋಗಿ ಈಗಲೇ 112 ಗೆ ಕರೆ ಮಾಡಿ.',
    ta: 'யாருக்காவது காயம் இருந்தாலோ, தீ அல்லது புகை இருந்தாலோ, காரிலிருந்து விலகி இப்போதே 112-க்கு அழையுங்கள்.',
    te: 'ఎవరికైనా గాయమైతే, లేదా మంటలు లేదా పొగ ఉంటే, కారు నుండి దూరంగా వెళ్ళి ఇప్పుడే 112 కి కాల్ చేయండి.',
  },
  to_person: {
    en: "I'll connect you to a person on our team. Please stay on the line.",
    hi: 'मैं आपको हमारी टीम के एक व्यक्ति से जोड़ रही हूँ। कृपया लाइन पर बने रहिए।',
    kn: 'ನಿಮ್ಮನ್ನು ನಮ್ಮ ತಂಡದ ಒಬ್ಬ ವ್ಯಕ್ತಿಗೆ ಸಂಪರ್ಕಿಸುತ್ತೇನೆ. ದಯವಿಟ್ಟು ಲೈನ್‌ನಲ್ಲಿ ಇರಿ.',
    ta: 'உங்களை எங்கள் டீமில் ஒருவருடன் இணைக்கிறேன். தயவுசெய்து லைனில் இருங்கள்.',
    te: 'మిమ్మల్ని మా టీమ్‌లో ఒకరికి కలుపుతున్నాను. దయచేసి లైన్‌లో ఉండండి.',
  },
  complaint_sorry: {
    en: "I'm sorry about that.",
    hi: 'इसके लिए माफ़ी चाहती हूँ।',
    kn: 'ಅದಕ್ಕಾಗಿ ಕ್ಷಮಿಸಿ.',
    ta: 'அதற்கு மன்னிக்கவும்.',
    te: 'అందుకు క్షమించండి.',
  },
  not_found: {
    en: "I don't have a price for that in my list.",
    hi: 'मेरी सूची में इसकी कीमत नहीं है।',
    kn: 'ನನ್ನ ಪಟ್ಟಿಯಲ್ಲಿ ಇದರ ಬೆಲೆ ಇಲ್ಲ.',
    ta: 'என் பட்டியலில் இதற்கான விலை இல்லை.',
    te: 'నా జాబితాలో దీని ధర లేదు.',
  },
  unsure_sorry: {
    en: "Sorry, I'm having trouble understanding.",
    hi: 'माफ़ कीजिए, मुझे ठीक से समझ नहीं आ रहा।',
    kn: 'ಕ್ಷಮಿಸಿ, ನನಗೆ ಸರಿಯಾಗಿ ಅರ್ಥವಾಗುತ್ತಿಲ್ಲ.',
    ta: 'மன்னிக்கவும், எனக்குச் சரியாகப் புரியவில்லை.',
    te: 'క్షమించండి, నాకు సరిగ్గా అర్థం కావడం లేదు.',
  },
  still_waiting_next: {
    en: "Our team is still busy with another caller. You're next. Please stay on the line.",
    hi: 'हमारी टीम अभी दूसरे कॉलर के साथ व्यस्त है। अगला नंबर आपका है। कृपया लाइन पर बने रहिए।',
    kn: 'ನಮ್ಮ ತಂಡ ಇನ್ನೂ ಬೇರೊಬ್ಬರ ಕರೆಯಲ್ಲಿ ಇದೆ. ಮುಂದಿನದು ನಿಮ್ಮದೇ. ದಯವಿಟ್ಟು ಲೈನ್‌ನಲ್ಲಿ ಇರಿ.',
    ta: 'எங்கள் டீம் இன்னும் வேறொரு அழைப்பில் இருக்கிறார்கள். அடுத்தது நீங்கள்தான். தயவுசெய்து லைனில் இருங்கள்.',
    te: 'మా టీమ్ ఇంకా వేరే కాలర్‌తో బిజీగా ఉంది. తర్వాత మీరే. దయచేసి లైన్‌లో ఉండండి.',
  },
  still_waiting_pos: {
    en: "Our team is still busy with other callers. You're number {position} in the queue. Please stay on the line.",
    hi: 'हमारी टीम अभी दूसरे कॉलर्स के साथ व्यस्त है। कतार में आपका नंबर {position} है। कृपया लाइन पर बने रहिए।',
    kn: 'ನಮ್ಮ ತಂಡ ಇನ್ನೂ ಬೇರೆ ಕರೆಗಳಲ್ಲಿ ಇದೆ. ಸಾಲಿನಲ್ಲಿ ನಿಮ್ಮ ಸಂಖ್ಯೆ {position}. ದಯವಿಟ್ಟು ಲೈನ್‌ನಲ್ಲಿ ಇರಿ.',
    ta: 'எங்கள் டீம் இன்னும் மற்ற அழைப்புகளில் இருக்கிறார்கள். வரிசையில் உங்கள் எண் {position}. தயவுசெய்து லைனில் இருங்கள்.',
    te: 'మా టీమ్ ఇంకా ఇతర కాలర్లతో బిజీగా ఉంది. క్యూలో మీ నంబర్ {position}. దయచేసి లైన్‌లో ఉండండి.',
  },
  // Speech heard but no words came through, twice (a whisper, a far-off phone).
  speak_up: {
    en: 'I can hear you faintly. Could you speak a little louder, or bring the phone closer?',
    hi: 'आपकी आवाज़ धीमी आ रही है। क्या आप थोड़ा ज़ोर से बोल सकते हैं, या फ़ोन पास ला सकते हैं?',
    ta: 'உங்க குரல் மெதுவா கேக்குது. கொஞ்சம் சத்தமா பேச முடியுமா, இல்ல போனை பக்கத்துல வைக்க முடியுமா?',
    kn: 'ನಿಮ್ಮ ಧ್ವನಿ ಮೆಲ್ಲಗೆ ಕೇಳಿಸುತ್ತಿದೆ. ಸ್ವಲ್ಪ ಜೋರಾಗಿ ಮಾತಾಡುತ್ತೀರಾ, ಅಥವಾ ಫೋನ್ ಹತ್ತಿರ ಇಡುತ್ತೀರಾ?',
    te: 'మీ గొంతు మెల్లగా వినిపిస్తోంది. కొంచెం గట్టిగా మాట్లాడగలరా, లేదా ఫోన్ దగ్గరగా పెట్టగలరా?',
  },
  // Waiting for a person and nothing heard from the caller for a long while.
  hold_still_there: {
    en: 'Are you still there? Say yes to keep your place in the queue.',
    hi: 'क्या आप लाइन पर हैं? कतार में अपनी जगह बनाए रखने के लिए हाँ कहिए।',
    ta: 'லைன்ல இருக்கீங்களா? வரிசையில உங்க இடம் இருக்க ஆமா சொல்லுங்க.',
    kn: 'ನೀವು ಲೈನ್‌ನಲ್ಲಿ ಇದ್ದೀರಾ? ಸಾಲಿನಲ್ಲಿ ನಿಮ್ಮ ಸ್ಥಾನ ಉಳಿಸಲು ಹೌದು ಎಂದು ಹೇಳಿ.',
    te: 'మీరు లైన్‌లో ఉన్నారా? క్యూలో మీ స్థానం ఉంచుకోవడానికి అవును అని చెప్పండి.',
  },
  hold_reassure: {
    en: "You're in the queue for a person on our team. Please stay on the line.",
    hi: 'आप हमारी टीम के व्यक्ति की कतार में हैं। कृपया लाइन पर बने रहिए।',
    kn: 'ನೀವು ನಮ್ಮ ತಂಡದ ವ್ಯಕ್ತಿಗಾಗಿ ಸಾಲಿನಲ್ಲಿ ಇದ್ದೀರಿ. ದಯವಿಟ್ಟು ಲೈನ್‌ನಲ್ಲಿ ಇರಿ.',
    ta: 'எங்கள் டீமில் ஒருவருக்காக நீங்கள் வரிசையில் இருக்கிறீர்கள். தயவுசெய்து லைனில் இருங்கள்.',
    te: 'మా టీమ్‌లో ఒకరి కోసం మీరు క్యూలో ఉన్నారు. దయచేసి లైన్‌లో ఉండండి.',
  },
  urgent_flagged: {
    en: "I've told our team it's urgent. Please stay on the line.",
    hi: 'मैंने टीम को बता दिया है कि यह ज़रूरी है। कृपया लाइन पर बने रहिए।',
    kn: 'ಇದು ತುರ್ತು ಎಂದು ತಂಡಕ್ಕೆ ತಿಳಿಸಿದ್ದೇನೆ. ದಯವಿಟ್ಟು ಲೈನ್‌ನಲ್ಲಿ ಇರಿ.',
    ta: 'இது அவசரம் என்று டீமிடம் சொல்லிவிட்டேன். தயவுசெய்து லைனில் இருங்கள்.',
    te: 'ఇది అత్యవసరం అని టీమ్‌కి చెప్పాను. దయచేసి లైన్‌లో ఉండండి.',
  },
  // Nobody at the desk: a statement, not a question. Said only when we hold a number to call.
  callback_later: {
    en: "Our team isn't available right now. We'll call you back on this number as soon as someone is free.",
    hi: 'अभी हमारी टीम उपलब्ध नहीं है। जैसे ही कोई खाली होगा, हम आपको इसी नंबर पर वापस कॉल करेंगे।',
    kn: 'ಈಗ ನಮ್ಮ ತಂಡ ಲಭ್ಯವಿಲ್ಲ. ಯಾರಾದರೂ ಖಾಲಿಯಾದ ತಕ್ಷಣ ಇದೇ ನಂಬರ್‌ಗೆ ನಿಮಗೆ ಮತ್ತೆ ಕರೆ ಮಾಡುತ್ತೇವೆ.',
    ta: 'இப்போது எங்கள் டீம் கிடைக்கவில்லை. யாராவது ஃப்ரீ ஆனவுடன் இதே நம்பருக்கு உங்களைத் திரும்ப அழைக்கிறோம்.',
    te: 'ప్రస్తుతం మా టీమ్ అందుబాటులో లేదు. ఎవరైనా ఖాళీ అయిన వెంటనే ఇదే నంబర్‌కి మీకు తిరిగి కాల్ చేస్తాము.',
  },
  // The wait reached its limit (20 minutes by default) with everyone still busy.
  callback_later_busy: {
    en: "Sorry for the long wait. Our team is still busy. We'll call you back on this number as soon as someone is free.",
    hi: 'इतनी देर इंतज़ार कराने के लिए माफ़ कीजिए। हमारी टीम अभी भी व्यस्त है। जैसे ही कोई खाली होगा, हम आपको इसी नंबर पर वापस कॉल करेंगे।',
    kn: 'ಇಷ್ಟು ಹೊತ್ತು ಕಾಯಿಸಿದ್ದಕ್ಕೆ ಕ್ಷಮಿಸಿ. ನಮ್ಮ ತಂಡ ಇನ್ನೂ ಬ್ಯುಸಿಯಾಗಿದೆ. ಯಾರಾದರೂ ಖಾಲಿಯಾದ ತಕ್ಷಣ ಇದೇ ನಂಬರ್‌ಗೆ ನಿಮಗೆ ಮತ್ತೆ ಕರೆ ಮಾಡುತ್ತೇವೆ.',
    ta: 'இவ்வளவு நேரம் காத்திருக்க வைத்ததற்கு மன்னிக்கவும். எங்கள் டீம் இன்னும் பிஸியாக உள்ளது. யாராவது ஃப்ரீ ஆனவுடன் இதே நம்பருக்கு உங்களைத் திரும்ப அழைக்கிறோம்.',
    te: 'ఇంతసేపు వేచి ఉంచినందుకు క్షమించండి. మా టీమ్ ఇంకా బిజీగా ఉంది. ఎవరైనా ఖాళీ అయిన వెంటనే ఇదే నంబర్‌కి మీకు తిరిగి కాల్ చేస్తాము.',
  },
  no_desk_sorry: {
    en: "I'm sorry nobody can take your call right now. Please call us again later.",
    hi: 'माफ़ कीजिए, अभी कोई आपकी कॉल नहीं ले सकता। कृपया बाद में फिर से कॉल कीजिए।',
    kn: 'ಕ್ಷಮಿಸಿ, ಈಗ ಯಾರೂ ನಿಮ್ಮ ಕರೆ ತೆಗೆದುಕೊಳ್ಳಲು ಆಗುತ್ತಿಲ್ಲ. ದಯವಿಟ್ಟು ಸ್ವಲ್ಪ ಸಮಯದ ನಂತರ ಮತ್ತೆ ಕರೆ ಮಾಡಿ.',
    ta: 'மன்னிக்கவும், இப்போது யாரும் உங்கள் அழைப்பை எடுக்க முடியவில்லை. தயவுசெய்து பிறகு மீண்டும் அழையுங்கள்.',
    te: 'క్షమించండి, ప్రస్తుతం ఎవరూ మీ కాల్ తీసుకోలేరు. దయచేసి తర్వాత మళ్ళీ కాల్ చేయండి.',
  },
  connected: {
    en: "You're connected.",
    hi: 'आप जुड़ गए हैं।',
    kn: 'ನಿಮ್ಮನ್ನು ಸಂಪರ್ಕಿಸಲಾಗಿದೆ.',
    ta: 'இணைக்கப்பட்டுவிட்டீர்கள்.',
    te: 'మీరు కనెక్ట్ అయ్యారు.',
  },
  wait_cancelled: {
    en: "Okay, I've taken you out of the queue.",
    hi: 'ठीक है, मैंने आपको कतार से हटा दिया है।',
    kn: 'ಸರಿ, ನಿಮ್ಮನ್ನು ಸಾಲಿನಿಂದ ತೆಗೆದಿದ್ದೇನೆ.',
    ta: 'சரி, உங்களை வரிசையிலிருந்து நீக்கிவிட்டேன்.',
    te: 'సరే, మిమ్మల్ని క్యూ నుండి తీసేశాను.',
  },
  cant_confirm: {
    en: "Sorry, I can't confirm that right now.",
    hi: 'माफ़ कीजिए, मैं अभी इसे पक्का नहीं कर पा रही।',
    kn: 'ಕ್ಷಮಿಸಿ, ಈಗ ಅದನ್ನು ಖಚಿತಪಡಿಸಲು ಆಗುತ್ತಿಲ್ಲ.',
    ta: 'மன்னிக்கவும், இப்போது அதை உறுதி செய்ய முடியவில்லை.',
    te: 'క్షమించండి, ప్రస్తుతం దాన్ని నిర్ధారించలేకపోతున్నాను.',
  },
  offer_person: {
    en: 'Shall I connect you to a person on our team?',
    hi: 'क्या मैं आपको हमारी टीम के किसी व्यक्ति से जोड़ दूँ?',
    kn: 'ನಿಮ್ಮನ್ನು ನಮ್ಮ ತಂಡದ ಒಬ್ಬರಿಗೆ ಸಂಪರ್ಕಿಸಲೇ?',
    ta: 'உங்களை எங்கள் டீமில் ஒருவருடன் இணைக்கட்டுமா?',
    te: 'మిమ్మల్ని మా టీమ్‌లో ఒకరికి కలపమంటారా?',
  },
  cant_connect: {
    en: "Sorry, I can't connect you to our team right now. Please call us again in a few minutes.",
    hi: 'माफ़ कीजिए, मैं अभी आपको टीम से नहीं जोड़ पा रही। कृपया कुछ मिनट बाद फिर से कॉल कीजिए।',
    kn: 'ಕ್ಷಮಿಸಿ, ಈಗ ನಿಮ್ಮನ್ನು ತಂಡಕ್ಕೆ ಸಂಪರ್ಕಿಸಲು ಆಗುತ್ತಿಲ್ಲ. ದಯವಿಟ್ಟು ಕೆಲವು ನಿಮಿಷಗಳ ನಂತರ ಮತ್ತೆ ಕರೆ ಮಾಡಿ.',
    ta: 'மன்னிக்கவும், இப்போது உங்களை டீமுடன் இணைக்க முடியவில்லை. சில நிமிடங்கள் கழித்து மீண்டும் அழையுங்கள்.',
    te: 'క్షమించండి, ప్రస్తుతం మిమ్మల్ని టీమ్‌కి కలపలేకపోతున్నాను. దయచేసి కొన్ని నిమిషాల తర్వాత మళ్ళీ కాల్ చేయండి.',
  },

  /* ---------- silence ---------- */
  still_there: {
    en: 'Are you still there?',
    hi: 'क्या आप लाइन पर हैं?',
    kn: 'ನೀವು ಲೈನ್‌ನಲ್ಲಿ ಇದ್ದೀರಾ?',
    ta: 'நீங்கள் லைனில் இருக்கிறீர்களா?',
    te: 'మీరు లైన్‌లో ఉన్నారా?',
  },
  silence_goodbye: {
    en: "I can't hear you, so I'll end the call now. Please call us again anytime. Goodbye.",
    hi: 'आपकी आवाज़ नहीं आ रही, इसलिए मैं कॉल खत्म कर रही हूँ। आप कभी भी फिर से कॉल कर सकते हैं। नमस्ते।',
    kn: 'ನಿಮ್ಮ ಧ್ವನಿ ಕೇಳಿಸುತ್ತಿಲ್ಲ, ಹಾಗಾಗಿ ಕರೆಯನ್ನು ಮುಗಿಸುತ್ತಿದ್ದೇನೆ. ಯಾವಾಗ ಬೇಕಾದರೂ ಮತ್ತೆ ಕರೆ ಮಾಡಿ. ನಮಸ್ಕಾರ.',
    ta: 'உங்கள் குரல் கேட்கவில்லை, அதனால் அழைப்பை முடிக்கிறேன். எப்போது வேண்டுமானாலும் மீண்டும் அழையுங்கள். வணக்கம்.',
    te: 'మీ మాట వినిపించడం లేదు, అందుకే కాల్ ముగిస్తున్నాను. ఎప్పుడైనా మళ్ళీ కాల్ చేయండి. నమస్కారం.',
  },

  /* ---------- the line itself: a long description, a dropped call ---------- */
  // Said once while a caller has been describing for a long time (CARFIX_LONG_TURN_MS);
  // it never ends their turn.
  listening_long: {
    en: "Okay, I'm listening.",
    hi: 'जी, मैं सुन रही हूँ।',
    kn: 'ಸರಿ, ನಾನು ಕೇಳುತ್ತಿದ್ದೇನೆ.',
    ta: 'சரி, நான் கேட்டுக்கொண்டிருக்கிறேன்.',
    te: 'సరే, నేను వింటున్నాను.',
  },
  // The same customer called back after the line dropped (their side or ours).
  resume_job_car: {
    en: 'We got cut off. You were telling me about {job} for your {car}. Shall we continue?',
    hi: 'कॉल कट गई थी। आप अपनी {car} के {job} के बारे में बता रहे थे। क्या हम आगे बढ़ें?',
    kn: 'ಕರೆ ಕಟ್ ಆಗಿತ್ತು. ನೀವು ನಿಮ್ಮ {car} ಗೆ {job} ಬಗ್ಗೆ ಹೇಳುತ್ತಿದ್ದಿರಿ. ಮುಂದುವರಿಸೋಣವೇ?',
    ta: 'அழைப்பு துண்டிக்கப்பட்டது. உங்க {car}-க்கு {job} பற்றி சொல்லிக்கொண்டிருந்தீர்கள். தொடரலாமா?',
    te: 'కాల్ కట్ అయింది. మీరు మీ {car} కి {job} గురించి చెబుతున్నారు. కొనసాగిద్దామా?',
  },
  resume_job: {
    en: 'We got cut off. You were telling me about {job}. Shall we continue?',
    hi: 'कॉल कट गई थी। आप {job} के बारे में बता रहे थे। क्या हम आगे बढ़ें?',
    kn: 'ಕರೆ ಕಟ್ ಆಗಿತ್ತು. ನೀವು {job} ಬಗ್ಗೆ ಹೇಳುತ್ತಿದ್ದಿರಿ. ಮುಂದುವರಿಸೋಣವೇ?',
    ta: 'அழைப்பு துண்டிக்கப்பட்டது. நீங்கள் {job} பற்றி சொல்லிக்கொண்டிருந்தீர்கள். தொடரலாமா?',
    te: 'కాల్ కట్ అయింది. మీరు {job} గురించి చెబుతున్నారు. కొనసాగిద్దామా?',
  },
  resume_plain: {
    en: 'We got cut off. Shall we continue?',
    hi: 'कॉल कट गई थी। क्या हम आगे बढ़ें?',
    kn: 'ಕರೆ ಕಟ್ ಆಗಿತ್ತು. ಮುಂದುವರಿಸೋಣವೇ?',
    ta: 'அழைப்பு துண்டிக்கப்பட்டது. தொடரலாமா?',
    te: 'కాల్ కట్ అయింది. కొనసాగిద్దామా?',
  },
  resume_ask_area: {
    en: 'Which area are you in?',
    hi: 'आप किस इलाके में हैं?',
    kn: 'ನೀವು ಯಾವ ಏರಿಯಾದಲ್ಲಿ ಇದ್ದೀರಿ?',
    ta: 'நீங்கள் எந்த ஏரியாவில் இருக்கிறீர்கள்?',
    te: 'మీరు ఏ ఏరియాలో ఉన్నారు?',
  },

  /* ---------- changing a booking ---------- */
  visit_found: {
    en: 'I see a visit for your {car} {when}.',
    hi: 'मुझे आपकी {car} की एक विज़िट दिख रही है, {when}।',
    kn: 'ನಿಮ್ಮ {car} ಗೆ ಒಂದು ಭೇಟಿ ಬುಕ್ ಆಗಿದೆ, {when}.',
    ta: 'உங்க {car}-க்கு ஒரு விசிட் இருக்கிறது, {when}.',
    te: 'మీ {car} కి ఒక విజిట్ ఉంది, {when}.',
  },
  ask_move_or_cancel: {
    en: 'Do you want to move it or cancel it?',
    hi: 'क्या आप इसे बदलना चाहते हैं या कैंसिल करना?',
    kn: 'ಇದನ್ನು ಬೇರೆ ಸಮಯಕ್ಕೆ ಬದಲಾಯಿಸಬೇಕೇ, ಅಥವಾ ಕ್ಯಾನ್ಸಲ್ ಮಾಡಬೇಕೇ?',
    ta: 'இதை வேறு நேரத்துக்கு மாற்றணுமா, அல்லது கேன்சல் செய்யணுமா?',
    te: 'దీన్ని వేరే సమయానికి మార్చాలా, లేక క్యాన్సిల్ చేయాలా?',
  },
  no_visit: {
    en: "I can't find an upcoming visit on this number.",
    hi: 'इस नंबर पर मुझे कोई आने वाली विज़िट नहीं मिल रही।',
    kn: 'ಈ ನಂಬರ್‌ನಲ್ಲಿ ಮುಂಬರುವ ಯಾವುದೇ ಭೇಟಿ ಕಾಣುತ್ತಿಲ್ಲ.',
    ta: 'இந்த நம்பரில் வரவிருக்கும் விசிட் எதுவும் கிடைக்கவில்லை.',
    te: 'ఈ నంబర్‌పై రాబోయే విజిట్ ఏదీ కనిపించడం లేదు.',
  },
  many_visits: {
    en: 'I see more than one visit on this number.',
    hi: 'इस नंबर पर एक से ज़्यादा विज़िट हैं।',
    kn: 'ಈ ನಂಬರ್‌ನಲ್ಲಿ ಒಂದಕ್ಕಿಂತ ಹೆಚ್ಚು ಭೇಟಿಗಳಿವೆ.',
    ta: 'இந்த நம்பரில் ஒன்றுக்கு மேற்பட்ட விசிட்கள் இருக்கின்றன.',
    te: 'ఈ నంబర్‌పై ఒకటి కంటే ఎక్కువ విజిట్లు ఉన్నాయి.',
  },
  offer_slots: {
    en: 'I can move it to {slot1}, or {slot2}. Which one suits you?',
    hi: 'मैं इसे {slot1}, या {slot2} कर सकती हूँ। आपको कौन सा ठीक लगेगा?',
    kn: 'ಇದನ್ನು {slot1}, ಅಥವಾ {slot2} ಗೆ ಬದಲಾಯಿಸಬಹುದು. ನಿಮಗೆ ಯಾವುದು ಸರಿ?',
    ta: 'இதை {slot1}, அல்லது {slot2}-க்கு மாற்றலாம். உங்களுக்கு எது சரி?',
    te: 'దీన్ని {slot1}, లేదా {slot2} కి మార్చగలను. మీకు ఏది సరిపోతుంది?',
  },
  offer_slot_one: {
    en: 'I can move it to {slot1}. Does that suit you?',
    hi: 'मैं इसे {slot1} कर सकती हूँ। क्या यह ठीक रहेगा?',
    kn: 'ಇದನ್ನು {slot1} ಗೆ ಬದಲಾಯಿಸಬಹುದು. ಅದು ಸರಿಯೇ?',
    ta: 'இதை {slot1}-க்கு மாற்றலாம். அது சரியா?',
    te: 'దీన్ని {slot1} కి మార్చగలను. అది సరిపోతుందా?',
  },
  no_slots: {
    en: "Sorry, I don't have another time free right now.",
    hi: 'माफ़ कीजिए, अभी कोई और समय खाली नहीं है।',
    kn: 'ಕ್ಷಮಿಸಿ, ಈಗ ಬೇರೆ ಸಮಯ ಖಾಲಿ ಇಲ್ಲ.',
    ta: 'மன்னிக்கவும், இப்போது வேறு நேரம் காலியாக இல்லை.',
    te: 'క్షమించండి, ప్రస్తుతం వేరే సమయం ఖాళీగా లేదు.',
  },
  ask_slot_again: {
    en: 'Which time suits you, the first or the second?',
    hi: 'कौन सा समय ठीक है, पहला या दूसरा?',
    kn: 'ಯಾವ ಸಮಯ ಸರಿ, ಮೊದಲನೆಯದೇ ಅಥವಾ ಎರಡನೆಯದೇ?',
    ta: 'எந்த நேரம் சரி, முதலாவதா இரண்டாவதா?',
    te: 'ఏ సమయం సరిపోతుంది, మొదటిదా రెండవదా?',
  },
  late_fee_warning: {
    en: "It's less than {hours} hours before the visit, so the {amount} rupee visit fee won't be refunded.",
    hi: 'विज़िट में {hours} घंटे से कम समय बचा है, इसलिए {amount} रुपये की विज़िट फ़ीस वापस नहीं होगी।',
    kn: 'ಭೇಟಿಗೆ {hours} ಗಂಟೆಗಿಂತ ಕಡಿಮೆ ಸಮಯ ಉಳಿದಿದೆ, ಹಾಗಾಗಿ {amount} ರೂಪಾಯಿ ಭೇಟಿ ಶುಲ್ಕ ವಾಪಸ್ ಸಿಗುವುದಿಲ್ಲ.',
    ta: 'விசிட்டுக்கு {hours} மணி நேரத்துக்கும் குறைவாக உள்ளது, அதனால் {amount} ரூபாய் வருகைக் கட்டணம் திரும்பக் கிடைக்காது.',
    te: 'విజిట్‌కి {hours} గంటల కంటే తక్కువ సమయం ఉంది, అందుకే {amount} రూపాయల విజిట్ ఫీజు తిరిగి రాదు.',
  },
  confirm_reschedule: {
    en: "So I'll move your {car} visit to {when}. Shall I go ahead?",
    hi: 'तो मैं आपकी {car} की विज़िट {when} कर दूँ। क्या आगे बढ़ूँ?',
    kn: 'ಹಾಗಾದರೆ ನಿಮ್ಮ {car} ಭೇಟಿಯನ್ನು {when} ಗೆ ಬದಲಾಯಿಸುತ್ತೇನೆ. ಮುಂದುವರಿಯಲೇ?',
    ta: 'அப்படியானால் உங்க {car} விசிட்டை {when}-க்கு மாற்றுகிறேன். தொடரட்டுமா?',
    te: 'అయితే మీ {car} విజిట్‌ని {when} కి మారుస్తాను. ముందుకు వెళ్ళమంటారా?',
  },
  rescheduled: {
    en: 'Done. Your visit is now {when}.',
    hi: 'हो गया। अब आपकी विज़िट {when} है।',
    kn: 'ಆಯಿತು. ಈಗ ನಿಮ್ಮ ಭೇಟಿ {when}.',
    ta: 'முடிந்தது. இப்போது உங்க விசிட் {when}.',
    te: 'అయిపోయింది. ఇప్పుడు మీ విజిట్ {when}.',
  },
  confirm_cancel: {
    en: "I'll cancel your {car} visit {when}.",
    hi: 'मैं आपकी {car} की {when} वाली विज़िट कैंसिल करूँगी।',
    kn: 'ನಿಮ್ಮ {car} ನ {when} ಭೇಟಿಯನ್ನು ಕ್ಯಾನ್ಸಲ್ ಮಾಡುತ್ತೇನೆ.',
    ta: 'உங்க {car}-இன் {when} விசிட்டை கேன்சல் செய்கிறேன்.',
    te: 'మీ {car} యొక్క {when} విజిట్‌ని క్యాన్సిల్ చేస్తాను.',
  },
  cancel_free: {
    en: "There's no charge for cancelling.",
    hi: 'कैंसिल करने का कोई चार्ज नहीं है।',
    kn: 'ಕ್ಯಾನ್ಸಲ್ ಮಾಡಲು ಯಾವುದೇ ಶುಲ್ಕ ಇಲ್ಲ.',
    ta: 'கேன்சல் செய்ய கட்டணம் இல்லை.',
    te: 'క్యాన్సిల్ చేయడానికి ఎలాంటి ఛార్జ్ లేదు.',
  },
  ask_cancel: {
    en: 'Shall I cancel it?',
    hi: 'क्या मैं इसे कैंसिल कर दूँ?',
    kn: 'ಕ್ಯಾನ್ಸಲ್ ಮಾಡಲೇ?',
    ta: 'கேன்சல் செய்யட்டுமா?',
    te: 'క్యాన్సిల్ చేయమంటారా?',
  },
  cancelled: {
    en: 'Done. Your visit is cancelled.',
    hi: 'हो गया। आपकी विज़िट कैंसिल हो गई है।',
    kn: 'ಆಯಿತು. ನಿಮ್ಮ ಭೇಟಿ ಕ್ಯಾನ್ಸಲ್ ಆಗಿದೆ.',
    ta: 'முடிந்தது. உங்க விசிட் கேன்சல் ஆகிவிட்டது.',
    te: 'అయిపోయింది. మీ విజిట్ క్యాన్సిల్ అయింది.',
  },
  nothing_changed: {
    en: "Okay, I haven't changed anything.",
    hi: 'ठीक है, मैंने कुछ नहीं बदला।',
    kn: 'ಸರಿ, ನಾನು ಏನೂ ಬದಲಾಯಿಸಿಲ್ಲ.',
    ta: 'சரி, நான் எதையும் மாற்றவில்லை.',
    te: 'సరే, నేను ఏమీ మార్చలేదు.',
  },
  cant_change: {
    en: "Sorry, I can't change this visit on the call now.",
    hi: 'माफ़ कीजिए, मैं अब इस कॉल पर यह विज़िट नहीं बदल सकती।',
    kn: 'ಕ್ಷಮಿಸಿ, ಈ ಕರೆಯಲ್ಲಿ ಈಗ ಈ ಭೇಟಿಯನ್ನು ಬದಲಾಯಿಸಲು ಆಗುವುದಿಲ್ಲ.',
    ta: 'மன்னிக்கவும், இந்த அழைப்பில் இப்போது இந்த விசிட்டை மாற்ற முடியாது.',
    te: 'క్షమించండి, ఈ కాల్‌లో ఇప్పుడు ఈ విజిట్‌ని మార్చలేను.',
  },
  visit_kept: {
    en: 'Thank you. Your visit stays as booked.',
    hi: 'धन्यवाद। आपकी विज़िट जैसी बुक है वैसी ही रहेगी।',
    kn: 'ಧನ್ಯವಾದ. ನಿಮ್ಮ ಭೇಟಿ ಬುಕ್ ಆದಂತೆಯೇ ಇರುತ್ತದೆ.',
    ta: 'நன்றி. உங்க விசிட் புக் செய்தபடியே இருக்கும்.',
    te: 'ధన్యవాదాలు. మీ విజిట్ బుక్ చేసినట్లే ఉంటుంది.',
  },

  /* ---------- the outbound confirmation call ---------- */
  outbound_open: {
    en: "Hello, this is CarFix calling about a car service visit. I'm an automated assistant.",
    hi: 'नमस्ते, मैं CarFix से एक कार सर्विस विज़िट के बारे में कॉल कर रही हूँ। मैं एक ऑटोमेटेड असिस्टेंट हूँ।',
    kn: 'ನಮಸ್ಕಾರ, ಕಾರು ಸರ್ವೀಸ್ ಭೇಟಿಯ ಬಗ್ಗೆ CarFix ನಿಂದ ಕರೆ ಮಾಡುತ್ತಿದ್ದೇನೆ. ನಾನು ಸ್ವಯಂಚಾಲಿತ ಸಹಾಯಕ.',
    ta: 'வணக்கம், ஒரு கார் சர்வீஸ் விசிட் பற்றி CarFix-இலிருந்து அழைக்கிறேன். நான் ஒரு தானியங்கி உதவியாளர்.',
    te: 'నమస్కారం, ఒక కార్ సర్వీస్ విజిట్ గురించి CarFix నుండి కాల్ చేస్తున్నాను. నేను ఆటోమేటెడ్ అసిస్టెంట్‌ని.',
  },
  ask_identity: {
    en: 'Am I speaking with {name}?',
    hi: 'क्या मेरी बात {name} जी से हो रही है?',
    kn: 'ನಾನು {name} ಅವರೊಂದಿಗೆ ಮಾತನಾಡುತ್ತಿದ್ದೇನೆಯೇ?',
    ta: 'நான் {name} அவர்களிடம் பேசுகிறேனா?',
    te: 'నేను {name} గారితో మాట్లాడుతున్నానా?',
  },
  wrong_person: {
    en: 'Sorry to bother you. Goodbye.',
    hi: 'परेशान करने के लिए माफ़ कीजिए। नमस्ते।',
    kn: 'ತೊಂದರೆ ಕೊಟ್ಟಿದ್ದಕ್ಕೆ ಕ್ಷಮಿಸಿ. ನಮಸ್ಕಾರ.',
    ta: 'தொந்தரவுக்கு மன்னிக்கவும். வணக்கம்.',
    te: 'ఇబ్బంది పెట్టినందుకు క్షమించండి. నమస్కారం.',
  },
  ask_keep_move_cancel: {
    en: 'Would you like to keep it, move it, or cancel it?',
    hi: 'क्या आप इसे ऐसे ही रखना चाहेंगे, बदलना चाहेंगे, या कैंसिल करना?',
    kn: 'ಇದನ್ನು ಹಾಗೆಯೇ ಇಡಬೇಕೇ, ಬದಲಾಯಿಸಬೇಕೇ, ಅಥವಾ ಕ್ಯಾನ್ಸಲ್ ಮಾಡಬೇಕೇ?',
    ta: 'இதை அப்படியே வைக்கணுமா, மாற்றணுமா, அல்லது கேன்சல் செய்யணுமா?',
    te: 'దీన్ని అలాగే ఉంచాలా, మార్చాలా, లేక క్యాన్సిల్ చేయాలా?',
  },
};
/* eslint-enable max-len */

const placeholdersOf = (template) => [...String(template).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

// A prompt is cacheable when nothing in it depends on the caller.
for (const entry of Object.values(PROMPTS)) entry.cache = placeholdersOf(entry.en).length === 0;

/* ---------- what the model may say ---------- */

// Digits in any of our scripts, money, big number words and clock words. A
// model-written line that contains any of these is dropped, so the model can
// never voice a price, a time or an amount.
const DIGITS = /[0-9०-९೦-೯௦-௯౦-౯]/;
const MONEY_WORDS =
  /₹|\brs\b|\brs\.|\binr\b|rupee|rupay|rupaye|rupiya|paise|paisa|\bfree\b|\bdiscount|\bcharge|\bfee\b|\bfees\b|रुपय|रुपए|रुपये|पैसे|फ़्री|मुफ्त|ರೂಪಾಯಿ|ರೂ\.|ಶುಲ್ಕ|ரூபாய்|ரூ\.|கட்டணம்|రూపాయ|రూ\.|ఫీజు/i;
const NUMBER_WORDS =
  /\b(hundred|thousand|lakh|lakhs|crore|half past|o'?clock|baje)\b|सौ|हज़ार|हजार|लाख|बजे|ನೂರು|ಸಾವಿರ|ಲಕ್ಷ|ಗಂಟೆಗೆ|நூறு|ஆயிரம்|லட்சம்|மணிக்கு|వంద|వెయ్యి|వేల|లక్ష|గంటలకు/i;

/** True when a line written by the model is safe to speak: no number, amount or time. */
function modelSafe(text) {
  const t = String(text || '');
  if (!t.trim()) return false;
  return !DIGITS.test(t) && !MONEY_WORDS.test(t) && !NUMBER_WORDS.test(t);
}

/* ---------- rendering ---------- */

const fill = (template, params) => template.replace(/\{(\w+)\}/g, (_, name) => (params[name] ?? '').toString());

/** One reply split into clauses at sentence ends, so audio can go out clause by clause. */
function splitClauses(text) {
  return String(text || '')
    .split(/(?<=[.?!।])\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/** The text of one prompt in one language (English if the language is missing). */
function text(id, lang, params = {}) {
  const entry = PROMPTS[id];
  if (!entry) throw new Error(`unknown prompt ${id}`);
  const out = fill(entry[lang] || entry.en, params).replace(/\s+/g, ' ').trim();
  // Latin-script lines start with a capital ("brake repair is…" → "Brake repair is…").
  return out.replace(/^[a-z]/, (c) => c.toUpperCase());
}

/**
 * Build one spoken reply from parts: [promptId, params] for a template, or
 * {model: text} for a line the model wrote (already filtered). Returns the
 * fields of a `say` action except genId, plus `parts` with the clause range of
 * each part (so the conductor knows which clause ends the quotation).
 */
function compose(lang, parts) {
  const ids = [];
  const clauses = [];
  const ranges = [];
  let lane = 'template';
  let cache = true;
  for (const part of parts.filter(Boolean)) {
    let id;
    let body;
    if (Array.isArray(part)) {
      // [id, params, {modelText}]: modelText marks a template that carries a
      // model-written label (the readback in the caller's own words).
      const [pid, params = {}, opts = {}] = part;
      id = pid;
      body = text(pid, lang, params);
      if (!PROMPTS[pid].cache) cache = false;
      if (opts.modelText) {
        lane = 'model';
        cache = false;
      }
    } else if (part && typeof part.model === 'string') {
      id = part.id || 'model.follow_up';
      body = part.model;
      lane = 'model';
      cache = false;
    } else continue;
    const from = clauses.length;
    for (const c of splitClauses(body)) clauses.push({ clauseId: clauses.length, text: c });
    ranges.push({ id, from, to: clauses.length - 1 });
    ids.push(id);
  }
  return { promptId: ids.join('+'), lang, lane, clauses, cache, ranges };
}

/* ---------- money, names and times, rendered by code ---------- */

const inr = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });

/** Integer paise → "3,200" (whole rupees, Indian digit grouping). */
function rupees(paise) {
  return inr.format(Math.round(Number(paise || 0) / 100));
}

const AND = { en: ' and ', hi: ' और ', kn: ' ಮತ್ತು ', ta: ' மற்றும் ', te: ' మరియు ' };

/** "brake repair and AC service" / "a, b and c" in the caller's language. */
function joinList(lang, items) {
  const list = items.filter(Boolean);
  if (list.length <= 1) return list[0] || '';
  return `${list.slice(0, -1).join(', ')}${AND[lang] || AND.en}${list[list.length - 1]}`;
}

// "Swift" sounds natural in English; "City" alone does not.
const KEEP_MAKE = new Set(['City']);

/** A car's name as spoken: the model name in English, the caller's script otherwise. */
function carName(car, lang) {
  if (!car) return '';
  const name = car.name || '';
  if (lang !== 'en') return pricing.spokenCar({ name }, lang) || name;
  // "Maruti Swift" (make "Maruti Suzuki") → "Swift"; "Hyundai i20" → "i20".
  const brand = (car.make || name).split(' ')[0];
  const short = brand && name.startsWith(`${brand} `) ? name.slice(brand.length + 1) : name;
  return KEEP_MAKE.has(short) ? name : short;
}

const jobName = (code, lang) => pricing.jobName(code, lang) || code;

/* ---------- visit windows, in India time ---------- */

const IST_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const DAY_WORDS = {
  en: ['today', 'tomorrow', 'the day after tomorrow'],
  hi: ['आज', 'कल', 'परसों'],
  kn: ['ಇಂದು', 'ನಾಳೆ', 'ನಾಡಿದ್ದು'],
  ta: ['இன்று', 'நாளை', 'நாளை மறுநாள்'],
  te: ['ఈరోజు', 'రేపు', 'ఎల్లుండి'],
};
const WEEKDAYS = {
  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  hi: ['रविवार', 'सोमवार', 'मंगलवार', 'बुधवार', 'गुरुवार', 'शुक्रवार', 'शनिवार'],
  kn: ['ಭಾನುವಾರ', 'ಸೋಮವಾರ', 'ಮಂಗಳವಾರ', 'ಬುಧವಾರ', 'ಗುರುವಾರ', 'ಶುಕ್ರವಾರ', 'ಶನಿವಾರ'],
  ta: ['ஞாயிற்றுக்கிழமை', 'திங்கட்கிழமை', 'செவ்வாய்க்கிழமை', 'புதன்கிழமை', 'வியாழக்கிழமை', 'வெள்ளிக்கிழமை', 'சனிக்கிழமை'],
  te: ['ఆదివారం', 'సోమవారం', 'మంగళవారం', 'బుధవారం', 'గురువారం', 'శుక్రవారం', 'శనివారం'],
};
const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAY_PARTS = {
  hi: ['सुबह', 'दोपहर', 'शाम'],
  kn: ['ಬೆಳಿಗ್ಗೆ', 'ಮಧ್ಯಾಹ್ನ', 'ಸಂಜೆ'],
  ta: ['காலை', 'மதியம்', 'மாலை'],
  te: ['ఉదయం', 'మధ్యాహ్నం', 'సాయంత్రం'],
};

const h12 = (h) => ((h + 11) % 12) + 1;
const dayPart = (h) => (h < 12 ? 0 : h < 16 ? 1 : 2);

/** A UTC time as India-time parts: day number since epoch, hour, minute, weekday. */
function istParts(ms) {
  const d = new Date(ms + IST_MS);
  return {
    day: Math.floor((ms + IST_MS) / DAY_MS),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    weekday: d.getUTCDay(),
    date: d.getUTCDate(),
    month: d.getUTCMonth(),
  };
}

/** The day part of a window: "tomorrow", "on Monday", "on 3 January". */
function dayText(lang, startMs, nowMs) {
  const s = istParts(startMs);
  const offset = s.day - istParts(nowMs).day;
  const words = DAY_WORDS[lang] || DAY_WORDS.en;
  if (offset >= 0 && offset <= 2) return words[offset];
  if (offset > 2 && offset < 7) {
    const name = (WEEKDAYS[lang] || WEEKDAYS.en)[s.weekday];
    if (lang === 'en') return `on ${name}`;
    if (lang === 'hi') return `${name} को`;
    return name;
  }
  if (lang === 'en') return `on ${s.date} ${MONTHS_EN[s.month]}`;
  return `${s.date}/${s.month + 1}`;
}

/**
 * A visit window as the caller hears it: "tomorrow, between 11 and 1",
 * "कल सुबह 11 से 1 बजे". Times are rendered in India time from UTC ISO strings.
 */
function windowText(lang, window, nowMs) {
  const startMs = Date.parse(window.start);
  const endMs = Date.parse(window.end);
  const s = istParts(startMs);
  const e = istParts(endMs);
  const day = dayText(lang, startMs, nowMs);
  const from = h12(s.hour) + (s.minute ? `:${String(s.minute).padStart(2, '0')}` : '');
  const to = h12(e.hour) + (e.minute ? `:${String(e.minute).padStart(2, '0')}` : '');
  const part = DAY_PARTS[lang] ? DAY_PARTS[lang][dayPart(s.hour)] : '';
  switch (lang) {
    case 'hi':
      return `${day} ${part} ${from} से ${to} बजे`;
    case 'kn':
      return `${day} ${part} ${from} ರಿಂದ ${to} ಗಂಟೆ`;
    case 'ta':
      return `${day} ${part} ${from} முதல் ${to} மணி வரை`;
    case 'te':
      return `${day} ${part} ${from} నుండి ${to} గంటల వరకు`;
    default:
      return `${day}, between ${from} and ${to}`;
  }
}

module.exports = {
  LANGS,
  PROMPTS,
  placeholdersOf,
  modelSafe,
  splitClauses,
  text,
  compose,
  rupees,
  joinList,
  carName,
  jobName,
  windowText,
  istParts,
  IST_MS,
};
