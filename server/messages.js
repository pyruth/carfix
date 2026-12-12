'use strict';

/**
 * In-app messages to the customer about a booking, in the five languages,
 * in the style of server/phrases.js (which the dialogue owns). A booking keeps
 * only the key and the values (`booking.notice = { key, vars, at }`); the text
 * is filled in the booking's language when a screen asks (bookings.customerView).
 *
 *   text(lang, key, vars) -> the message, falling back to English
 */

const MESSAGES = {
  en: {
    mechanicChanged: "Your mechanic had to change. We'll confirm the new mechanic in a few minutes.",
    mechanicConfirmed: '{name} will come for your visit, at the same time.',
    missed: "Our mechanic came but couldn't find you. Please pick a new time in the app.",
    missedNoFee: 'No visit fee is charged.',
    missedFee: 'The visit fee of ₹{fee} is due.',
    priceAbove: "The final price is higher than the range we told you on the call. Your mechanic's reason: {reason}",
    talkToDesk: 'Talk to the desk',
    deskWillCall: 'We have asked the desk to call you. They will ring you shortly.',
    pickNewTime: 'Pick a new time',
  },
  hi: {
    mechanicChanged: 'आपका मैकेनिक बदलना पड़ा। हम कुछ ही मिनटों में नए मैकेनिक की पुष्टि करेंगे।',
    mechanicConfirmed: '{name} उसी समय आपकी विज़िट के लिए आएंगे।',
    missed: 'हमारा मैकेनिक आया था, लेकिन आप नहीं मिले। कृपया ऐप में नया समय चुनें।',
    missedNoFee: 'कोई विज़िट फ़ीस नहीं ली जाएगी।',
    missedFee: '₹{fee} की विज़िट फ़ीस देनी होगी।',
    priceAbove: 'फ़ाइनल कीमत कॉल पर बताई गई रेंज से ज़्यादा है। मैकेनिक का कारण: {reason}',
    talkToDesk: 'टीम से बात करें',
    deskWillCall: 'हमने टीम से आपको कॉल करने को कहा है। वे जल्द ही आपको कॉल करेंगे।',
    pickNewTime: 'नया समय चुनें',
  },
  kn: {
    mechanicChanged: 'ನಿಮ್ಮ ಮೆಕ್ಯಾನಿಕ್ ಬದಲಾಗಬೇಕಾಯಿತು. ಕೆಲವೇ ನಿಮಿಷಗಳಲ್ಲಿ ಹೊಸ ಮೆಕ್ಯಾನಿಕ್ ಅನ್ನು ಖಚಿತಪಡಿಸುತ್ತೇವೆ.',
    mechanicConfirmed: '{name} ಅದೇ ಸಮಯಕ್ಕೆ ನಿಮ್ಮ ಭೇಟಿಗೆ ಬರುತ್ತಾರೆ.',
    missed: 'ನಮ್ಮ ಮೆಕ್ಯಾನಿಕ್ ಬಂದಿದ್ದರು, ಆದರೆ ನೀವು ಸಿಗಲಿಲ್ಲ. ದಯವಿಟ್ಟು ಆ್ಯಪ್‌ನಲ್ಲಿ ಹೊಸ ಸಮಯ ಆರಿಸಿ.',
    missedNoFee: 'ಯಾವುದೇ ಭೇಟಿ ಶುಲ್ಕ ಇಲ್ಲ.',
    missedFee: '₹{fee} ಭೇಟಿ ಶುಲ್ಕ ಪಾವತಿಸಬೇಕು.',
    priceAbove: 'ಅಂತಿಮ ಬೆಲೆ ಕರೆಯಲ್ಲಿ ಹೇಳಿದ ಶ್ರೇಣಿಗಿಂತ ಹೆಚ್ಚಾಗಿದೆ. ಮೆಕ್ಯಾನಿಕ್ ನೀಡಿದ ಕಾರಣ: {reason}',
    talkToDesk: 'ತಂಡದೊಂದಿಗೆ ಮಾತನಾಡಿ',
    deskWillCall: 'ನಿಮಗೆ ಕರೆ ಮಾಡಲು ತಂಡಕ್ಕೆ ಹೇಳಿದ್ದೇವೆ. ಸ್ವಲ್ಪ ಹೊತ್ತಿನಲ್ಲಿ ಕರೆ ಮಾಡುತ್ತಾರೆ.',
    pickNewTime: 'ಹೊಸ ಸಮಯ ಆರಿಸಿ',
  },
  ta: {
    mechanicChanged: 'உங்கள் மெக்கானிக் மாற வேண்டியதாயிற்று. சில நிமிடங்களில் புதிய மெக்கானிக்கை உறுதிப்படுத்துவோம்.',
    mechanicConfirmed: '{name} அதே நேரத்தில் உங்கள் வருகைக்கு வருவார்.',
    missed: 'எங்கள் மெக்கானிக் வந்தார், ஆனால் உங்களைச் சந்திக்க முடியவில்லை. ஆப்பில் புதிய நேரத்தைத் தேர்ந்தெடுக்கவும்.',
    missedNoFee: 'வருகைக் கட்டணம் இல்லை.',
    missedFee: '₹{fee} வருகைக் கட்டணம் செலுத்த வேண்டும்.',
    priceAbove: 'இறுதி விலை அழைப்பில் சொன்ன வரம்பை விட அதிகம். மெக்கானிக் சொன்ன காரணம்: {reason}',
    talkToDesk: 'குழுவிடம் பேசுங்கள்',
    deskWillCall: 'உங்களை அழைக்கக் குழுவிடம் சொல்லியிருக்கிறோம். விரைவில் அழைப்பார்கள்.',
    pickNewTime: 'புதிய நேரத்தைத் தேர்ந்தெடுக்கவும்',
  },
  te: {
    mechanicChanged: 'మీ మెకానిక్ మారాల్సి వచ్చింది. కొన్ని నిమిషాల్లో కొత్త మెకానిక్‌ను నిర్ధారిస్తాము.',
    mechanicConfirmed: '{name} అదే సమయానికి మీ విజిట్‌కు వస్తారు.',
    missed: 'మా మెకానిక్ వచ్చారు, కానీ మీరు కనిపించలేదు. దయచేసి యాప్‌లో కొత్త సమయం ఎంచుకోండి.',
    missedNoFee: 'విజిట్ ఫీజు లేదు.',
    missedFee: '₹{fee} విజిట్ ఫీజు చెల్లించాలి.',
    priceAbove: 'ఫైనల్ ధర కాల్‌లో చెప్పిన పరిధి కంటే ఎక్కువ. మెకానిక్ చెప్పిన కారణం: {reason}',
    talkToDesk: 'టీమ్‌తో మాట్లాడండి',
    deskWillCall: 'మీకు కాల్ చేయమని టీమ్‌కు చెప్పాము. త్వరలోనే కాల్ చేస్తారు.',
    pickNewTime: 'కొత్త సమయం ఎంచుకోండి',
  },
};

const fill = (template, vars = {}) => template.replace(/\{(\w+)\}/g, (all, name) => (vars[name] == null ? all : String(vars[name])));

/** One message in `lang` (English when the language or key is missing). */
function text(lang, key, vars) {
  const template = (MESSAGES[lang] && MESSAGES[lang][key]) || MESSAGES.en[key];
  return template ? fill(template, vars) : '';
}

module.exports = { MESSAGES, text };
