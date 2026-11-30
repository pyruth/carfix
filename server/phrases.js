'use strict';

/**
 * Everything the assistant says, and the text of the messages it sends,
 * in each supported language.
 *
 * Replies that carry a price, a time or a promise are fixed templates on
 * purpose: the AI never writes a number the caller hears. The only words the
 * AI writes itself are short follow-up questions about symptoms.
 */

const LANGUAGES = [
  { id: 'en', locale: 'en-IN', name: 'English', sample: 'My car keeps switching off at signals' },
  { id: 'kn', locale: 'kn-IN', name: 'ಕನ್ನಡ', sample: 'ನನ್ನ ಕಾರಿನ ಬ್ರೇಕ್‌ನಲ್ಲಿ ಶಬ್ದ ಬರುತ್ತಿದೆ' },
  { id: 'hi', locale: 'hi-IN', name: 'हिन्दी', sample: 'गाड़ी बार बार बंद हो रही है' },
  { id: 'ta', locale: 'ta-IN', name: 'தமிழ்', sample: 'என் கார் ஏசி கூலிங் ஆகல' },
  { id: 'te', locale: 'te-IN', name: 'తెలుగు', sample: 'నా కారు స్టార్ట్ అవ్వడం లేదు' },
];

const LANGUAGE_IDS = LANGUAGES.map((l) => l.id);

const PHRASES = {
  en: {
    greet: 'Hello, this is {brand}. What is the problem with your car?',
    greetAny: 'Hello, this is {brand}. You can speak in Kannada, Hindi, Tamil, Telugu or English. What is the problem with your car?',
    askProblemAgain: 'Sorry, I did not catch that. What is happening with the car? For example, a noise, a warning light, or it will not start.',
    askCar: 'Okay, {job}. Which car is it?',
    askCarAgain: 'Which car is it? For example, Swift, Creta or Innova.',
    askArea: 'Got it, {car}. Which area and city are you in?',
    askAreaBoth: 'Okay, {job} for your {car}. Which area and city are you in?',
    askAreaAgain: 'Which area and city? For example, Andheri in Mumbai, or Koramangala in Bangalore.',
    confirmOther: '{garage}: rated {rating}, {slot}, about {price} rupees. Shall I book it?',
    confirmOtherVisit: '{garage}: rated {rating}, {slot}. Shall I book the visit?',
    endNoBooking: 'Okay, nothing is booked. The quotes are on your phone if you change your mind. Thank you for calling {brand}.',
    costFixed: '{job} costs about {price} rupees.',
    visitNeeded: 'A mechanic needs to check this first. The visit is {fee} rupees.',
    sentOptions: 'I have sent 3 options to your phone.',
    offer: '{garage} can come {slot}. Shall I book it?',
    offerPickup: '{garage} can pick up the car {slot} and drop it back. Shall I book it?',
    notBooked: 'No problem. Would you like the cheapest, the best rated, or the earliest? Or say no to finish.',
    askChoiceAgain: 'Shall I book {garage}? Please say yes or no.',
    booked: 'Done. Your booking number is {id}. {garage} will come {slot}. The mechanic will confirm the price before starting. Thank you for calling {brand}.',
    bookedPickup: 'Done. Your booking number is {id}. {garage} will pick up your car {slot}. You approve the price before any work. Thank you for calling {brand}.',
    handoffEmergency: 'This sounds urgent. I am connecting you to our team right now. Please stay on the line, and stay somewhere safe.',
    handoffHuman: 'Sure. I am connecting you to our team. They already have your details, so you will not need to repeat them.',
    handoffComplaint: 'I am sorry about that. I am connecting you to our team now. They can see everything you have told me.',
    handoffUnsure: 'Sorry, I could not understand properly. I am connecting you to our team. They will have what you told me.',
    handoffNoCoverage: 'We do not have partner garages there yet. I am transferring your call to a real person on our team now. They can see what you told me.',
    askCity: 'Which city is that in?',
    handoffOffTopic: 'I can only help with car repairs and bookings here. I am connecting you to our support team now.',
    and: ' and ',
    addedJob: 'Okay, I have added {job}.',
    changeProblem: 'Okay. Tell me again, what is the problem with the car?',
    updated: 'Okay, updated.',
    offTopic: 'Sorry, I can only help with car repairs and bookings. For anything else, our support team can help.',
    timeOk: '{garage} can come {slot}. Shall I book it?',
    timeNone: '{garage} is not free then. The earliest is {slot}. Shall I book that?',
    faqFee: 'The {fee} rupee visit is for the mechanic to come and find the fault. You hear the repair price before any work starts.',
    faqVisit: 'At the visit, the mechanic checks the car and sends the final price to your phone. Nothing starts until you approve it.',
    faqFinal: 'The price I gave is an estimate. The mechanic sends the final price to your phone, and work starts only after you approve it.',
    faqTime: 'Most doorstep jobs take one to two hours. Clutch and body work need the workshop, so the garage picks up the car and drops it back.',
    faqPickup: 'For clutch and body work, the garage picks up the car and drops it back. Other jobs are done at your doorstep.',
    faqPay: 'You pay the garage after the work is done, once you have approved the final price.',
    faqGarages: 'We suggest three partner garages near you: the lowest price, the best rated, and the earliest visit.',
    noInput: 'I could not hear you. Please say that again.',
  },

  hi: {
    greet: 'नमस्ते, यह {brand} है। बताइए, आपकी गाड़ी में क्या दिक्कत है?',
    greetAny: 'नमस्ते, यह {brand} है। आप हिंदी, कन्नड़, तमिल, तेलुगु या अंग्रेज़ी में बोल सकते हैं। बताइए, गाड़ी में क्या दिक्कत है?',
    askProblemAgain: 'माफ़ कीजिए, मैं समझ नहीं पाई। गाड़ी में क्या हो रहा है? जैसे कोई आवाज़, कोई लाइट जल रही है, या गाड़ी स्टार्ट नहीं हो रही।',
    askCar: 'ठीक है, {job}। आपकी गाड़ी कौन सी है?',
    askCarAgain: 'कौन सी गाड़ी है? जैसे स्विफ्ट, क्रेटा या इनोवा।',
    askArea: 'जी, {car}। आप किस इलाके और शहर में हैं?',
    askAreaBoth: 'ठीक है, {car} के लिए {job}। आप किस इलाके और शहर में हैं?',
    askAreaAgain: 'कौन सा इलाका और शहर? जैसे दिल्ली में करोल बाग, या मुंबई में अंधेरी।',
    confirmOther: '{garage}: रेटिंग {rating}, {slot}, लगभग {price} रुपये। क्या मैं बुक कर दूँ?',
    confirmOtherVisit: '{garage}: रेटिंग {rating}, {slot}। क्या मैं जाँच बुक कर दूँ?',
    endNoBooking: 'ठीक है, कुछ बुक नहीं हुआ। अगर मन बदले तो कोटेशन आपके फ़ोन पर हैं। {brand} को कॉल करने के लिए धन्यवाद।',
    costFixed: '{job} का खर्च लगभग {price} रुपये है।',
    visitNeeded: 'इसे पहले मैकेनिक को देखना होगा। विज़िट {fee} रुपये की है।',
    sentOptions: 'मैंने 3 विकल्प आपके फ़ोन पर भेज दिए हैं।',
    offer: '{garage} {slot} आ सकता है। क्या मैं बुक कर दूँ?',
    offerPickup: '{garage} {slot} गाड़ी ले जाकर वापस छोड़ सकता है। क्या मैं बुक कर दूँ?',
    notBooked: 'कोई बात नहीं। सबसे सस्ता, सबसे अच्छी रेटिंग, या सबसे जल्दी वाला? या खत्म करने के लिए नहीं बोलिए।',
    askChoiceAgain: 'क्या मैं {garage} बुक कर दूँ? हाँ या नहीं बोलिए।',
    booked: 'हो गया। आपका बुकिंग नंबर {id} है। {garage} {slot} आएगा। काम से पहले मैकेनिक कीमत बताएगा। {brand} को कॉल करने के लिए धन्यवाद।',
    bookedPickup: 'हो गया। आपका बुकिंग नंबर {id} है। {garage} {slot} आपकी गाड़ी ले जाएगा। काम से पहले कीमत आप मंज़ूर करेंगे। {brand} को कॉल करने के लिए धन्यवाद।',
    handoffEmergency: 'यह ज़रूरी लग रहा है। मैं आपको अभी हमारी टीम से जोड़ रही हूँ। कृपया लाइन पर रहिए, और किसी सुरक्षित जगह पर रहिए।',
    handoffHuman: 'ज़रूर। मैं आपको हमारी टीम से जोड़ रही हूँ। आपकी जानकारी उनके पास है, आपको दोबारा बताना नहीं पड़ेगा।',
    handoffComplaint: 'इसके लिए माफ़ी चाहती हूँ। मैं आपको अभी हमारी टीम से जोड़ रही हूँ। आपने जो बताया, वह सब उनके पास है।',
    handoffUnsure: 'माफ़ कीजिए, मैं ठीक से समझ नहीं पाई। मैं आपको हमारी टीम से जोड़ रही हूँ। आपने जो बताया, वह उनके पास है।',
    handoffNoCoverage: 'वहाँ अभी हमारे पार्टनर गैराज नहीं हैं। मैं आपकी कॉल अभी हमारी टीम के एक व्यक्ति को ट्रांसफ़र कर रही हूँ। आपने जो बताया, वह उनके पास है।',
    askCity: 'यह किस शहर में है?',
    handoffOffTopic: 'मैं यहाँ सिर्फ़ गाड़ी की रिपेयर और बुकिंग में मदद कर सकती हूँ। मैं आपको अभी हमारी सपोर्ट टीम से जोड़ रही हूँ।',
    and: ' और ',
    addedJob: 'ठीक है, मैंने {job} भी जोड़ दिया।',
    changeProblem: 'ठीक है। फिर से बताइए, गाड़ी में क्या दिक्कत है?',
    updated: 'ठीक है, बदल दिया।',
    offTopic: 'माफ़ कीजिए, मैं सिर्फ़ गाड़ी की रिपेयर और बुकिंग में मदद कर सकती हूँ। बाकी किसी बात के लिए हमारी सपोर्ट टीम मदद करेगी।',
    timeOk: '{garage} {slot} आ सकते हैं। बुक कर दूँ?',
    timeNone: 'उस समय {garage} खाली नहीं हैं। सबसे पहले {slot} हो सकता है। वह बुक कर दूँ?',
    faqFee: '{fee} रुपये की विज़िट में मैकेनिक आपके पास आकर खराबी ढूँढेंगे। कोई भी काम शुरू होने से पहले आपको रिपेयर की कीमत बताई जाएगी।',
    faqVisit: 'विज़िट पर मैकेनिक गाड़ी देखेंगे और फ़ाइनल कीमत आपके फ़ोन पर भेजेंगे। आपकी मंज़ूरी के बिना काम शुरू नहीं होगा।',
    faqFinal: 'मैंने जो कीमत बताई वह अनुमान है। फ़ाइनल कीमत मैकेनिक आपके फ़ोन पर भेजेंगे, और आपकी मंज़ूरी के बाद ही काम शुरू होगा।',
    faqTime: 'घर पर होने वाले ज़्यादातर काम एक से दो घंटे में हो जाते हैं। क्लच और बॉडी का काम वर्कशॉप में होता है, इसलिए गैराज गाड़ी ले जाकर वापस छोड़ देता है।',
    faqPickup: 'क्लच और बॉडी के काम के लिए गैराज गाड़ी ले जाकर वापस छोड़ देता है। बाकी काम आपके घर पर ही होते हैं।',
    faqPay: 'काम पूरा होने के बाद, फ़ाइनल कीमत मंज़ूर करने पर आप गैराज को पेमेंट करते हैं।',
    faqGarages: 'हम आपके पास के तीन पार्टनर गैराज बताते हैं: सबसे सस्ता, सबसे अच्छी रेटिंग वाला, और सबसे जल्दी आने वाला।',
    noInput: 'आपकी आवाज़ नहीं आई। कृपया फिर से बोलिए।',
  },

  kn: {
    greet: 'ನಮಸ್ಕಾರ, ಇದು {brand}. ಹೇಳಿ, ನಿಮ್ಮ ಕಾರಿನಲ್ಲಿ ಏನು ಸಮಸ್ಯೆ?',
    greetAny: 'ನಮಸ್ಕಾರ, ಇದು {brand}. ನೀವು ಕನ್ನಡ, ಹಿಂದಿ, ತಮಿಳು, ತೆಲುಗು ಅಥವಾ ಇಂಗ್ಲಿಷ್‌ನಲ್ಲಿ ಮಾತನಾಡಬಹುದು. ಹೇಳಿ, ಕಾರಿನಲ್ಲಿ ಏನು ಸಮಸ್ಯೆ?',
    askProblemAgain: 'ಕ್ಷಮಿಸಿ, ನನಗೆ ಅರ್ಥವಾಗಲಿಲ್ಲ. ಕಾರಿನಲ್ಲಿ ಏನಾಗುತ್ತಿದೆ? ಉದಾಹರಣೆಗೆ ಏನಾದರೂ ಶಬ್ದ, ಎಚ್ಚರಿಕೆ ಲೈಟ್, ಅಥವಾ ಕಾರು ಸ್ಟಾರ್ಟ್ ಆಗುತ್ತಿಲ್ಲ.',
    askCar: 'ಸರಿ, {job}. ನಿಮ್ಮ ಕಾರು ಯಾವುದು?',
    askCarAgain: 'ಯಾವ ಕಾರು? ಉದಾಹರಣೆಗೆ ಸ್ವಿಫ್ಟ್, ಕ್ರೆಟಾ ಅಥವಾ ಇನ್ನೋವಾ.',
    askArea: 'ಸರಿ, {car}. ನೀವು ಯಾವ ಊರು, ಯಾವ ಏರಿಯಾದಲ್ಲಿ ಇದ್ದೀರಿ?',
    askAreaBoth: 'ಸರಿ, {car} ಕಾರಿಗೆ {job}. ನೀವು ಯಾವ ಊರು, ಯಾವ ಏರಿಯಾದಲ್ಲಿ ಇದ್ದೀರಿ?',
    askAreaAgain: 'ಯಾವ ಊರು, ಯಾವ ಏರಿಯಾ? ಉದಾಹರಣೆಗೆ ಬೆಂಗಳೂರಿನ ಕೋರಮಂಗಲ, ಅಥವಾ ಹೈದರಾಬಾದ್‌ನ ಕೂಕಟ್‌ಪಲ್ಲಿ.',
    confirmOther: '{garage}: ರೇಟಿಂಗ್ {rating}, {slot}, ಸುಮಾರು {price} ರೂಪಾಯಿ. ಬುಕ್ ಮಾಡಲೇ?',
    confirmOtherVisit: '{garage}: ರೇಟಿಂಗ್ {rating}, {slot}. ಪರಿಶೀಲನೆ ಬುಕ್ ಮಾಡಲೇ?',
    endNoBooking: 'ಸರಿ, ಏನೂ ಬುಕ್ ಆಗಿಲ್ಲ. ಮನಸ್ಸು ಬದಲಾದರೆ ಕೊಟೇಶನ್‌ಗಳು ನಿಮ್ಮ ಫೋನ್‌ನಲ್ಲಿವೆ. {brand} ಗೆ ಕರೆ ಮಾಡಿದ್ದಕ್ಕೆ ಧನ್ಯವಾದ.',
    costFixed: '{job} ಸುಮಾರು {price} ರೂಪಾಯಿ ಆಗುತ್ತದೆ.',
    visitNeeded: 'ಇದನ್ನು ಮೊದಲು ಮೆಕ್ಯಾನಿಕ್ ಪರಿಶೀಲಿಸಬೇಕು. ಭೇಟಿಗೆ {fee} ರೂಪಾಯಿ.',
    sentOptions: '3 ಆಯ್ಕೆಗಳನ್ನು ನಿಮ್ಮ ಫೋನ್‌ಗೆ ಕಳುಹಿಸಿದ್ದೇನೆ.',
    offer: '{garage} {slot} ಬರಬಹುದು. ಬುಕ್ ಮಾಡಲೇ?',
    offerPickup: '{garage} {slot} ಕಾರನ್ನು ತೆಗೆದುಕೊಂಡು ಹೋಗಿ ಮತ್ತೆ ತಂದು ಬಿಡಬಹುದು. ಬುಕ್ ಮಾಡಲೇ?',
    notBooked: 'ಪರವಾಗಿಲ್ಲ. ಕಡಿಮೆ ಬೆಲೆ, ಉತ್ತಮ ರೇಟಿಂಗ್, ಅಥವಾ ಬೇಗ ಬರುವವರು? ಅಥವಾ ಮುಗಿಸಲು ಬೇಡ ಎಂದು ಹೇಳಿ.',
    askChoiceAgain: '{garage} ಬುಕ್ ಮಾಡಲೇ? ಹೌದು ಅಥವಾ ಬೇಡ ಎಂದು ಹೇಳಿ.',
    booked: 'ಆಯಿತು. ನಿಮ್ಮ ಬುಕಿಂಗ್ ಸಂಖ್ಯೆ {id}. {garage} {slot} ಬರುತ್ತಾರೆ. ಕೆಲಸಕ್ಕೆ ಮುಂಚೆ ಮೆಕ್ಯಾನಿಕ್ ಬೆಲೆ ತಿಳಿಸುತ್ತಾರೆ. {brand} ಗೆ ಕರೆ ಮಾಡಿದ್ದಕ್ಕೆ ಧನ್ಯವಾದ.',
    bookedPickup: 'ಆಯಿತು. ನಿಮ್ಮ ಬುಕಿಂಗ್ ಸಂಖ್ಯೆ {id}. {garage} {slot} ನಿಮ್ಮ ಕಾರನ್ನು ತೆಗೆದುಕೊಂಡು ಹೋಗುತ್ತಾರೆ. ಕೆಲಸಕ್ಕೆ ಮುಂಚೆ ಬೆಲೆಯನ್ನು ನೀವೇ ಒಪ್ಪುತ್ತೀರಿ. {brand} ಗೆ ಕರೆ ಮಾಡಿದ್ದಕ್ಕೆ ಧನ್ಯವಾದ.',
    handoffEmergency: 'ಇದು ತುರ್ತು ಎಂದು ಅನಿಸುತ್ತಿದೆ. ಈಗಲೇ ನಿಮ್ಮನ್ನು ನಮ್ಮ ತಂಡಕ್ಕೆ ಸಂಪರ್ಕಿಸುತ್ತಿದ್ದೇನೆ. ದಯವಿಟ್ಟು ಲೈನ್‌ನಲ್ಲಿ ಇರಿ, ಮತ್ತು ಸುರಕ್ಷಿತ ಸ್ಥಳದಲ್ಲಿ ಇರಿ.',
    handoffHuman: 'ಖಂಡಿತ. ನಿಮ್ಮನ್ನು ನಮ್ಮ ತಂಡಕ್ಕೆ ಸಂಪರ್ಕಿಸುತ್ತಿದ್ದೇನೆ. ನಿಮ್ಮ ವಿವರಗಳು ಅವರ ಬಳಿ ಇವೆ, ಮತ್ತೆ ಹೇಳಬೇಕಾಗಿಲ್ಲ.',
    handoffComplaint: 'ಅದಕ್ಕಾಗಿ ಕ್ಷಮಿಸಿ. ಈಗಲೇ ನಿಮ್ಮನ್ನು ನಮ್ಮ ತಂಡಕ್ಕೆ ಸಂಪರ್ಕಿಸುತ್ತಿದ್ದೇನೆ. ನೀವು ಹೇಳಿದ್ದೆಲ್ಲಾ ಅವರಿಗೆ ಕಾಣುತ್ತದೆ.',
    handoffUnsure: 'ಕ್ಷಮಿಸಿ, ನನಗೆ ಸರಿಯಾಗಿ ಅರ್ಥವಾಗಲಿಲ್ಲ. ನಿಮ್ಮನ್ನು ನಮ್ಮ ತಂಡಕ್ಕೆ ಸಂಪರ್ಕಿಸುತ್ತಿದ್ದೇನೆ. ನೀವು ಹೇಳಿದ್ದು ಅವರ ಬಳಿ ಇದೆ.',
    handoffNoCoverage: 'ಅಲ್ಲಿ ಇನ್ನೂ ನಮ್ಮ ಪಾಲುದಾರ ಗ್ಯಾರೇಜ್‌ಗಳಿಲ್ಲ. ನಿಮ್ಮ ಕರೆಯನ್ನು ಈಗ ನಮ್ಮ ತಂಡದ ಒಬ್ಬ ವ್ಯಕ್ತಿಗೆ ವರ್ಗಾಯಿಸುತ್ತಿದ್ದೇನೆ. ನೀವು ಹೇಳಿದ್ದು ಅವರ ಬಳಿ ಇದೆ.',
    askCity: 'ಅದು ಯಾವ ಊರಿನಲ್ಲಿದೆ?',
    handoffOffTopic: 'ನಾನು ಇಲ್ಲಿ ಕಾರು ರಿಪೇರಿ ಮತ್ತು ಬುಕಿಂಗ್‌ಗೆ ಮಾತ್ರ ಸಹಾಯ ಮಾಡಬಲ್ಲೆ. ಈಗ ನಿಮ್ಮನ್ನು ನಮ್ಮ ಸಪೋರ್ಟ್ ತಂಡಕ್ಕೆ ಸಂಪರ್ಕಿಸುತ್ತಿದ್ದೇನೆ.',
    and: ' ಮತ್ತು ',
    addedJob: 'ಸರಿ, {job} ಕೂಡ ಸೇರಿಸಿದ್ದೇನೆ.',
    changeProblem: 'ಸರಿ. ಮತ್ತೆ ಹೇಳಿ, ಕಾರಿನಲ್ಲಿ ಏನು ಸಮಸ್ಯೆ?',
    updated: 'ಸರಿ, ಬದಲಾಯಿಸಿದ್ದೇನೆ.',
    offTopic: 'ಕ್ಷಮಿಸಿ, ನಾನು ಕಾರು ರಿಪೇರಿ ಮತ್ತು ಬುಕಿಂಗ್‌ಗೆ ಮಾತ್ರ ಸಹಾಯ ಮಾಡಬಲ್ಲೆ. ಬೇರೆ ವಿಷಯಕ್ಕೆ ನಮ್ಮ ಸಪೋರ್ಟ್ ತಂಡ ಸಹಾಯ ಮಾಡುತ್ತದೆ.',
    timeOk: '{garage} {slot} ಬರಬಹುದು. ಬುಕ್ ಮಾಡಲಾ?',
    timeNone: 'ಆ ಸಮಯದಲ್ಲಿ {garage} ಖಾಲಿ ಇಲ್ಲ. ಮೊದಲ ಸಮಯ {slot}. ಅದನ್ನು ಬುಕ್ ಮಾಡಲಾ?',
    faqFee: '{fee} ರೂಪಾಯಿ ವಿಸಿಟ್‌ನಲ್ಲಿ ಮೆಕ್ಯಾನಿಕ್ ಬಂದು ದೋಷ ಹುಡುಕುತ್ತಾರೆ. ಯಾವುದೇ ಕೆಲಸ ಶುರುವಾಗುವ ಮುಂಚೆ ರಿಪೇರಿ ಬೆಲೆ ತಿಳಿಸುತ್ತಾರೆ.',
    faqVisit: 'ವಿಸಿಟ್‌ನಲ್ಲಿ ಮೆಕ್ಯಾನಿಕ್ ಕಾರು ಪರಿಶೀಲಿಸಿ ಅಂತಿಮ ಬೆಲೆಯನ್ನು ನಿಮ್ಮ ಫೋನ್‌ಗೆ ಕಳುಹಿಸುತ್ತಾರೆ. ನಿಮ್ಮ ಒಪ್ಪಿಗೆ ಇಲ್ಲದೆ ಕೆಲಸ ಶುರುವಾಗುವುದಿಲ್ಲ.',
    faqFinal: 'ನಾನು ಹೇಳಿದ ಬೆಲೆ ಅಂದಾಜು. ಅಂತಿಮ ಬೆಲೆಯನ್ನು ಮೆಕ್ಯಾನಿಕ್ ನಿಮ್ಮ ಫೋನ್‌ಗೆ ಕಳುಹಿಸುತ್ತಾರೆ, ನೀವು ಒಪ್ಪಿದ ಮೇಲೆ ಮಾತ್ರ ಕೆಲಸ ಶುರು.',
    faqTime: 'ಮನೆಯ ಬಳಿ ಮಾಡುವ ಹೆಚ್ಚಿನ ಕೆಲಸಗಳು ಒಂದರಿಂದ ಎರಡು ಗಂಟೆ ತೆಗೆದುಕೊಳ್ಳುತ್ತವೆ. ಕ್ಲಚ್ ಮತ್ತು ಬಾಡಿ ಕೆಲಸಕ್ಕೆ ಗ್ಯಾರೇಜ್ ಕಾರನ್ನು ತೆಗೆದುಕೊಂಡು ಹೋಗಿ ವಾಪಸ್ ಬಿಡುತ್ತದೆ.',
    faqPickup: 'ಕ್ಲಚ್ ಮತ್ತು ಬಾಡಿ ಕೆಲಸಕ್ಕೆ ಗ್ಯಾರೇಜ್ ಕಾರನ್ನು ತೆಗೆದುಕೊಂಡು ಹೋಗಿ ವಾಪಸ್ ಬಿಡುತ್ತದೆ. ಉಳಿದ ಕೆಲಸಗಳು ನಿಮ್ಮ ಮನೆ ಬಳಿಯೇ ಆಗುತ್ತವೆ.',
    faqPay: 'ಕೆಲಸ ಮುಗಿದ ಮೇಲೆ, ಅಂತಿಮ ಬೆಲೆ ಒಪ್ಪಿದ ನಂತರ ನೀವು ಗ್ಯಾರೇಜ್‌ಗೆ ಹಣ ಕೊಡುತ್ತೀರಿ.',
    faqGarages: 'ನಿಮ್ಮ ಹತ್ತಿರದ ಮೂರು ಪಾಲುದಾರ ಗ್ಯಾರೇಜ್‌ಗಳನ್ನು ಸೂಚಿಸುತ್ತೇವೆ: ಕಡಿಮೆ ಬೆಲೆ, ಉತ್ತಮ ರೇಟಿಂಗ್ ಮತ್ತು ಬೇಗ ಬರುವವರು.',
    noInput: 'ನಿಮ್ಮ ಧ್ವನಿ ಕೇಳಿಸಲಿಲ್ಲ. ದಯವಿಟ್ಟು ಮತ್ತೊಮ್ಮೆ ಹೇಳಿ.',
  },

  ta: {
    greet: 'வணக்கம், இது {brand}. சொல்லுங்க, உங்க காரில் என்ன பிரச்சனை?',
    greetAny: 'வணக்கம், இது {brand}. தமிழ், கன்னடம், இந்தி, தெலுங்கு அல்லது ஆங்கிலத்தில் பேசலாம். சொல்லுங்க, காரில் என்ன பிரச்சனை?',
    askProblemAgain: 'மன்னிக்கவும், எனக்குப் புரியவில்லை. காரில் என்ன ஆகுது? உதாரணமாக ஏதாவது சத்தம், எச்சரிக்கை லைட், அல்லது கார் ஸ்டார்ட் ஆகவில்லை.',
    askCar: 'சரி, {job}. உங்க கார் எது?',
    askCarAgain: 'எந்த கார்? உதாரணமாக ஸ்விஃப்ட், கிரெட்டா அல்லது இன்னோவா.',
    askArea: 'சரி, {car}. நீங்க எந்த ஊர், எந்த ஏரியாவில் இருக்கீங்க?',
    askAreaBoth: 'சரி, {car} காருக்கு {job}. நீங்க எந்த ஊர், எந்த ஏரியாவில் இருக்கீங்க?',
    askAreaAgain: 'எந்த ஊர், எந்த ஏரியா? உதாரணமாக சென்னையில் அண்ணா நகர், அல்லது கோவையில் ஆர்.எஸ். புரம்.',
    confirmOther: '{garage}: ரேட்டிங் {rating}, {slot}, சுமார் {price} ரூபாய். புக் செய்யட்டுமா?',
    confirmOtherVisit: '{garage}: ரேட்டிங் {rating}, {slot}. பரிசோதனையை புக் செய்யட்டுமா?',
    endNoBooking: 'சரி, எதுவும் புக் ஆகவில்லை. மனம் மாறினால் கொட்டேஷன்கள் உங்க போனில் இருக்கு. {brand} அழைத்ததற்கு நன்றி.',
    costFixed: '{job} சுமார் {price} ரூபாய் ஆகும்.',
    visitNeeded: 'இதை முதலில் மெக்கானிக் பார்க்க வேண்டும். வருகைக்கு {fee} ரூபாய்.',
    sentOptions: '3 ஆப்ஷன்களை உங்க போனுக்கு அனுப்பிவிட்டேன்.',
    offer: '{garage} {slot} வரலாம். புக் செய்யட்டுமா?',
    offerPickup: '{garage} {slot} காரை எடுத்துச் சென்று திரும்பக் கொண்டு வந்து விடலாம். புக் செய்யட்டுமா?',
    notBooked: 'பரவாயில்லை. குறைந்த விலை, சிறந்த ரேட்டிங், அல்லது சீக்கிரம் வருபவர்? அல்லது முடிக்க வேண்டாம் என்று சொல்லுங்க.',
    askChoiceAgain: '{garage} புக் செய்யட்டுமா? ஆமா அல்லது வேண்டாம் என்று சொல்லுங்க.',
    booked: 'முடிந்தது. உங்க புக்கிங் எண் {id}. {garage} {slot} வருவார்கள். வேலைக்கு முன் மெக்கானிக் விலையைச் சொல்வார். {brand} அழைத்ததற்கு நன்றி.',
    bookedPickup: 'முடிந்தது. உங்க புக்கிங் எண் {id}. {garage} {slot} உங்க காரை எடுத்துச் செல்வார்கள். வேலைக்கு முன் விலையை நீங்களே ஒப்புக்கொள்வீர்கள். {brand} அழைத்ததற்கு நன்றி.',
    handoffEmergency: 'இது அவசரம் போலத் தெரிகிறது. இப்போதே உங்களை எங்கள் டீமுடன் இணைக்கிறேன். லைனில் இருங்க, பாதுகாப்பான இடத்தில் இருங்க.',
    handoffHuman: 'சரி. உங்களை எங்கள் டீமுடன் இணைக்கிறேன். உங்க விவரங்கள் அவர்களிடம் இருக்கு, மறுபடியும் சொல்ல வேண்டாம்.',
    handoffComplaint: 'அதற்கு மன்னிக்கவும். இப்போதே உங்களை எங்கள் டீமுடன் இணைக்கிறேன். நீங்க சொன்னது எல்லாம் அவர்களுக்குத் தெரியும்.',
    handoffUnsure: 'மன்னிக்கவும், எனக்குச் சரியாகப் புரியவில்லை. உங்களை எங்கள் டீமுடன் இணைக்கிறேன். நீங்க சொன்னது அவர்களிடம் இருக்கு.',
    handoffNoCoverage: 'அங்கே இன்னும் எங்க பார்ட்னர் கேரேஜ்கள் இல்லை. உங்க அழைப்பை இப்போ எங்க டீமில் ஒருவருக்கு மாற்றுகிறேன். நீங்க சொன்னது அவங்களுக்குத் தெரியும்.',
    askCity: 'அது எந்த ஊரில் இருக்கு?',
    handoffOffTopic: 'இங்கே கார் ரிப்பேர் மற்றும் புக்கிங்கில் மட்டும்தான் நான் உதவ முடியும். இப்போ உங்களை எங்க சப்போர்ட் டீமுடன் இணைக்கிறேன்.',
    and: ' மற்றும் ',
    addedJob: 'சரி, {job} சேர்த்துட்டேன்.',
    changeProblem: 'சரி. மறுபடியும் சொல்லுங்க, கார்ல என்ன பிரச்சனை?',
    updated: 'சரி, மாத்திட்டேன்.',
    offTopic: 'மன்னிக்கவும், கார் ரிப்பேர் மற்றும் புக்கிங்கில் மட்டும்தான் நான் உதவ முடியும். மற்ற விஷயங்களுக்கு எங்க சப்போர்ட் டீம் உதவுவாங்க.',
    timeOk: '{garage} {slot} வரலாம். புக் பண்ணட்டுமா?',
    timeNone: 'அந்த நேரத்தில் {garage} கிடைக்காது. முதல் நேரம் {slot}. அதை புக் பண்ணட்டுமா?',
    faqFee: '{fee} ரூபாய் விசிட்டில் மெக்கானிக் வந்து பிரச்சனையை கண்டுபிடிப்பார். எந்த வேலையும் ஆரம்பிக்கும் முன் ரிப்பேர் விலையை சொல்வார்.',
    faqVisit: 'விசிட்டில் மெக்கானிக் காரை பார்த்து இறுதி விலையை உங்க போனுக்கு அனுப்புவார். நீங்க ஒப்புக்கொள்ளாமல் வேலை ஆரம்பிக்காது.',
    faqFinal: 'நான் சொன்னது ஒரு மதிப்பீடு. இறுதி விலையை மெக்கானிக் உங்க போனுக்கு அனுப்புவார், நீங்க ஒப்புக்கொண்ட பிறகுதான் வேலை ஆரம்பிக்கும்.',
    faqTime: 'வீட்டிலேயே செய்யும் பெரும்பாலான வேலைகள் ஒன்று முதல் இரண்டு மணி நேரம் ஆகும். கிளட்ச் மற்றும் பாடி வேலைக்கு கேரேஜ் காரை எடுத்துச் சென்று திரும்ப விட்டுவிடும்.',
    faqPickup: 'கிளட்ச் மற்றும் பாடி வேலைக்கு கேரேஜ் காரை எடுத்துச் சென்று திரும்ப விட்டுவிடும். மற்ற வேலைகள் உங்க வீட்டிலேயே நடக்கும்.',
    faqPay: 'வேலை முடிந்து, இறுதி விலையை ஒப்புக்கொண்ட பிறகு கேரேஜுக்கு பணம் கொடுக்கலாம்.',
    faqGarages: 'உங்க பக்கத்தில் உள்ள மூன்று பார்ட்னர் கேரேஜ்களை சொல்வோம்: குறைந்த விலை, சிறந்த ரேட்டிங், சீக்கிரம் வருபவர்.',
    noInput: 'உங்க குரல் கேட்கவில்லை. மறுபடியும் சொல்லுங்க.',
  },

  te: {
    greet: 'నమస్కారం, ఇది {brand}. చెప్పండి, మీ కారులో ఏం సమస్య?',
    greetAny: 'నమస్కారం, ఇది {brand}. మీరు తెలుగు, కన్నడ, హిందీ, తమిళం లేదా ఇంగ్లీష్‌లో మాట్లాడవచ్చు. చెప్పండి, కారులో ఏం సమస్య?',
    askProblemAgain: 'క్షమించండి, నాకు అర్థం కాలేదు. కారుకి ఏమవుతోంది? ఉదాహరణకు ఏదైనా శబ్దం, హెచ్చరిక లైట్, లేదా కారు స్టార్ట్ అవ్వడం లేదు.',
    askCar: 'సరే, {job}. మీ కారు ఏది?',
    askCarAgain: 'ఏ కారు? ఉదాహరణకు స్విఫ్ట్, క్రెటా లేదా ఇన్నోవా.',
    askArea: 'సరే, {car}. మీరు ఏ ఊరు, ఏ ఏరియాలో ఉన్నారు?',
    askAreaBoth: 'సరే, {car} కారుకి {job}. మీరు ఏ ఊరు, ఏ ఏరియాలో ఉన్నారు?',
    askAreaAgain: 'ఏ ఊరు, ఏ ఏరియా? ఉదాహరణకు హైదరాబాద్‌లో కూకట్‌పల్లి, లేదా బెంగళూరులో కోరమంగళ.',
    confirmOther: '{garage}: రేటింగ్ {rating}, {slot}, సుమారు {price} రూపాయలు. బుక్ చేయమంటారా?',
    confirmOtherVisit: '{garage}: రేటింగ్ {rating}, {slot}. చెకప్ బుక్ చేయమంటారా?',
    endNoBooking: 'సరే, ఏదీ బుక్ కాలేదు. మనసు మారితే కొటేషన్లు మీ ఫోన్‌లో ఉన్నాయి. {brand} కి కాల్ చేసినందుకు ధన్యవాదాలు.',
    costFixed: '{job} సుమారు {price} రూపాయలు అవుతుంది.',
    visitNeeded: 'దీన్ని ముందు మెకానిక్ చూడాలి. విజిట్‌కి {fee} రూపాయలు.',
    sentOptions: '3 ఆప్షన్లు మీ ఫోన్‌కి పంపాను.',
    offer: '{garage} {slot} రాగలరు. బుక్ చేయమంటారా?',
    offerPickup: '{garage} {slot} కారుని తీసుకెళ్ళి తిరిగి దింపగలరు. బుక్ చేయమంటారా?',
    notBooked: 'పర్వాలేదు. తక్కువ ధర, మంచి రేటింగ్, లేదా త్వరగా వచ్చేవారు? లేదా ముగించడానికి వద్దు అని చెప్పండి.',
    askChoiceAgain: '{garage} బుక్ చేయమంటారా? అవును లేదా వద్దు అని చెప్పండి.',
    booked: 'అయిపోయింది. మీ బుకింగ్ నంబర్ {id}. {garage} {slot} వస్తారు. పనికి ముందు మెకానిక్ ధర చెబుతారు. {brand} కి కాల్ చేసినందుకు ధన్యవాదాలు.',
    bookedPickup: 'అయిపోయింది. మీ బుకింగ్ నంబర్ {id}. {garage} {slot} మీ కారుని తీసుకెళ్తారు. పనికి ముందు ధరను మీరే ఒప్పుకుంటారు. {brand} కి కాల్ చేసినందుకు ధన్యవాదాలు.',
    handoffEmergency: 'ఇది అత్యవసరంగా అనిపిస్తోంది. ఇప్పుడే మిమ్మల్ని మా టీమ్‌కి కలుపుతున్నాను. దయచేసి లైన్‌లో ఉండండి, సురక్షితమైన చోట ఉండండి.',
    handoffHuman: 'తప్పకుండా. మిమ్మల్ని మా టీమ్‌కి కలుపుతున్నాను. మీ వివరాలు వాళ్ళ దగ్గర ఉన్నాయి, మళ్ళీ చెప్పాల్సిన అవసరం లేదు.',
    handoffComplaint: 'అందుకు క్షమించండి. ఇప్పుడే మిమ్మల్ని మా టీమ్‌కి కలుపుతున్నాను. మీరు చెప్పినదంతా వాళ్ళకి కనిపిస్తుంది.',
    handoffUnsure: 'క్షమించండి, నాకు సరిగ్గా అర్థం కాలేదు. మిమ్మల్ని మా టీమ్‌కి కలుపుతున్నాను. మీరు చెప్పింది వాళ్ళ దగ్గర ఉంటుంది.',
    handoffNoCoverage: 'అక్కడ ఇంకా మా పార్ట్‌నర్ గ్యారేజీలు లేవు. మీ కాల్‌ని ఇప్పుడు మా టీమ్‌లో ఒకరికి బదిలీ చేస్తున్నాను. మీరు చెప్పినది వాళ్ళకు తెలుసు.',
    askCity: 'అది ఏ ఊరిలో ఉంది?',
    handoffOffTopic: 'ఇక్కడ నేను కార్ రిపేర్ మరియు బుకింగ్‌లో మాత్రమే సహాయం చేయగలను. ఇప్పుడు మిమ్మల్ని మా సపోర్ట్ టీమ్‌కి కలుపుతున్నాను.',
    and: ' మరియు ',
    addedJob: 'సరే, {job} కూడా చేర్చాను.',
    changeProblem: 'సరే. మళ్ళీ చెప్పండి, కారులో ఏం సమస్య?',
    updated: 'సరే, మార్చాను.',
    offTopic: 'క్షమించండి, నేను కార్ రిపేర్ మరియు బుకింగ్‌లో మాత్రమే సహాయం చేయగలను. వేరే విషయాలకు మా సపోర్ట్ టీమ్ సహాయం చేస్తుంది.',
    timeOk: '{garage} {slot} రావచ్చు. బుక్ చేయనా?',
    timeNone: 'ఆ సమయంలో {garage} అందుబాటులో లేదు. మొదటి సమయం {slot}. అది బుక్ చేయనా?',
    faqFee: '{fee} రూపాయల విజిట్‌లో మెకానిక్ వచ్చి సమస్యను కనుక్కుంటారు. ఏ పని మొదలుపెట్టే ముందు రిపేర్ ధర చెబుతారు.',
    faqVisit: 'విజిట్‌లో మెకానిక్ కారు చూసి తుది ధరను మీ ఫోన్‌కి పంపుతారు. మీరు ఒప్పుకోకుండా పని మొదలవదు.',
    faqFinal: 'నేను చెప్పింది అంచనా ధర. తుది ధరను మెకానిక్ మీ ఫోన్‌కి పంపుతారు, మీరు ఒప్పుకున్న తర్వాతే పని మొదలవుతుంది.',
    faqTime: 'ఇంటి దగ్గర చేసే చాలా పనులు ఒకటి నుండి రెండు గంటలు పడతాయి. క్లచ్ మరియు బాడీ పనికి గ్యారేజ్ కారును తీసుకెళ్లి తిరిగి వదిలిపెడుతుంది.',
    faqPickup: 'క్లచ్ మరియు బాడీ పనికి గ్యారేజ్ కారును తీసుకెళ్లి తిరిగి వదిలిపెడుతుంది. మిగతా పనులు మీ ఇంటి దగ్గరే జరుగుతాయి.',
    faqPay: 'పని పూర్తయ్యాక, తుది ధర ఒప్పుకున్న తర్వాత మీరు గ్యారేజ్‌కి డబ్బు చెల్లిస్తారు.',
    faqGarages: 'మీ దగ్గర ఉన్న మూడు పార్ట్‌నర్ గ్యారేజీలు చెబుతాం: తక్కువ ధర, మంచి రేటింగ్, త్వరగా వచ్చేవారు.',
    noInput: 'మీ మాట వినిపించలేదు. దయచేసి మళ్ళీ చెప్పండి.',
  },
};

/** Text of the messages that arrive on the caller's phone. */
const MESSAGES = {
  en: {
    quotesTitle: 'Your 3 quotes',
    quotesNote: 'Estimates. The mechanic confirms the final price before any work.',
    quotesNoteVisit: 'Visit fee ₹{fee}. Most repairs like this start from ₹{low}. You approve the final price before any work.',
    cheapest: 'Lowest price',
    best_rated: 'Best rated',
    earliest: 'Earliest',
    suggested: 'Suggested',
    bookedTitle: 'Booking confirmed',
    doorstep: 'Mechanic comes to you',
    pickup: 'Pickup and drop',
    finalTitle: 'Final quote from {garage}',
    finalNote: 'The estimate was ₹{estimate}. Approve to start the work.',
    total: 'Total',
    approve: 'Approve',
    decline: 'Decline',
    approved: 'Approved. {garage} has started the work.',
    declined: 'Declined. No work will be done.',
    declinedVisit: 'Declined. You pay only the ₹{fee} visit fee.',
  },
  hi: {
    quotesTitle: 'आपके 3 कोटेशन',
    quotesNote: 'ये अनुमान हैं। कोई भी काम शुरू करने से पहले मैकेनिक फ़ाइनल कीमत बताएगा।',
    quotesNoteVisit: 'विज़िट फ़ीस ₹{fee}। ऐसी ज़्यादातर मरम्मत ₹{low} से शुरू होती है। काम से पहले फ़ाइनल कीमत आप मंज़ूर करेंगे।',
    cheapest: 'सबसे सस्ता',
    best_rated: 'सबसे अच्छी रेटिंग',
    earliest: 'सबसे जल्दी',
    suggested: 'सुझाव',
    bookedTitle: 'बुकिंग पक्की',
    doorstep: 'मैकेनिक आपके पास आएगा',
    pickup: 'गाड़ी ले जाना और छोड़ना',
    finalTitle: '{garage} का फ़ाइनल कोटेशन',
    finalNote: 'अनुमान ₹{estimate} था। काम शुरू करने के लिए मंज़ूर करें।',
    total: 'कुल',
    approve: 'मंज़ूर',
    decline: 'मना करें',
    approved: 'मंज़ूर। {garage} ने काम शुरू कर दिया है।',
    declined: 'मना कर दिया। कोई काम नहीं होगा।',
    declinedVisit: 'मना कर दिया। आपको सिर्फ़ ₹{fee} विज़िट फ़ीस देनी है।',
  },
  kn: {
    quotesTitle: 'ನಿಮ್ಮ 3 ಕೊಟೇಶನ್‌ಗಳು',
    quotesNote: 'ಇವು ಅಂದಾಜು ಬೆಲೆಗಳು. ಕೆಲಸಕ್ಕೆ ಮುಂಚೆ ಮೆಕ್ಯಾನಿಕ್ ಅಂತಿಮ ಬೆಲೆ ತಿಳಿಸುತ್ತಾರೆ.',
    quotesNoteVisit: 'ಭೇಟಿ ಶುಲ್ಕ ₹{fee}. ಇಂತಹ ಹೆಚ್ಚಿನ ರಿಪೇರಿಗಳು ₹{low} ರಿಂದ ಶುರುವಾಗುತ್ತವೆ. ಕೆಲಸಕ್ಕೆ ಮುಂಚೆ ಅಂತಿಮ ಬೆಲೆಯನ್ನು ನೀವೇ ಒಪ್ಪುತ್ತೀರಿ.',
    cheapest: 'ಕಡಿಮೆ ಬೆಲೆ',
    best_rated: 'ಉತ್ತಮ ರೇಟಿಂಗ್',
    earliest: 'ಬೇಗ ಬರುವವರು',
    suggested: 'ಸಲಹೆ',
    bookedTitle: 'ಬುಕಿಂಗ್ ಖಚಿತ',
    doorstep: 'ಮೆಕ್ಯಾನಿಕ್ ನಿಮ್ಮ ಬಳಿ ಬರುತ್ತಾರೆ',
    pickup: 'ಪಿಕಪ್ ಮತ್ತು ಡ್ರಾಪ್',
    finalTitle: '{garage} ಅವರ ಅಂತಿಮ ಕೊಟೇಶನ್',
    finalNote: 'ಅಂದಾಜು ₹{estimate} ಇತ್ತು. ಕೆಲಸ ಶುರು ಮಾಡಲು ಒಪ್ಪಿಗೆ ನೀಡಿ.',
    total: 'ಒಟ್ಟು',
    approve: 'ಒಪ್ಪಿಗೆ',
    decline: 'ನಿರಾಕರಿಸಿ',
    approved: 'ಒಪ್ಪಿಗೆ ಸಿಕ್ಕಿದೆ. {garage} ಕೆಲಸ ಶುರು ಮಾಡಿದ್ದಾರೆ.',
    declined: 'ನಿರಾಕರಿಸಲಾಗಿದೆ. ಯಾವುದೇ ಕೆಲಸ ಮಾಡಲಾಗುವುದಿಲ್ಲ.',
    declinedVisit: 'ನಿರಾಕರಿಸಲಾಗಿದೆ. ನೀವು ₹{fee} ಭೇಟಿ ಶುಲ್ಕ ಮಾತ್ರ ಕೊಡಬೇಕು.',
  },
  ta: {
    quotesTitle: 'உங்க 3 கொட்டேஷன்கள்',
    quotesNote: 'இவை மதிப்பீடுகள். வேலைக்கு முன் மெக்கானிக் இறுதி விலையைச் சொல்வார்.',
    quotesNoteVisit: 'வருகைக் கட்டணம் ₹{fee}. இது போன்ற பெரும்பாலான பழுதுகள் ₹{low} இலிருந்து தொடங்கும். வேலைக்கு முன் இறுதி விலையை நீங்களே ஒப்புக்கொள்வீர்கள்.',
    cheapest: 'குறைந்த விலை',
    best_rated: 'சிறந்த ரேட்டிங்',
    earliest: 'சீக்கிரம் வருபவர்',
    suggested: 'பரிந்துரை',
    bookedTitle: 'புக்கிங் உறுதி',
    doorstep: 'மெக்கானிக் உங்களிடம் வருவார்',
    pickup: 'பிக்கப் மற்றும் டிராப்',
    finalTitle: '{garage} இன் இறுதி கொட்டேஷன்',
    finalNote: 'மதிப்பீடு ₹{estimate}. வேலையைத் தொடங்க ஒப்புதல் தாருங்கள்.',
    total: 'மொத்தம்',
    approve: 'ஒப்புதல்',
    decline: 'மறு',
    approved: 'ஒப்புதல் பெற்றது. {garage} வேலையைத் தொடங்கிவிட்டார்கள்.',
    declined: 'மறுக்கப்பட்டது. எந்த வேலையும் செய்யப்படாது.',
    declinedVisit: 'மறுக்கப்பட்டது. ₹{fee} வருகைக் கட்டணம் மட்டும் செலுத்தினால் போதும்.',
  },
  te: {
    quotesTitle: 'మీ 3 కొటేషన్లు',
    quotesNote: 'ఇవి అంచనాలు. పని ముందు మెకానిక్ చివరి ధర చెబుతారు.',
    quotesNoteVisit: 'విజిట్ ఫీజు ₹{fee}. ఇలాంటి చాలా రిపేర్లు ₹{low} నుండి మొదలవుతాయి. పనికి ముందు చివరి ధరను మీరే ఒప్పుకుంటారు.',
    cheapest: 'తక్కువ ధర',
    best_rated: 'మంచి రేటింగ్',
    earliest: 'త్వరగా వచ్చేవారు',
    suggested: 'సలహా',
    bookedTitle: 'బుకింగ్ ఖరారు',
    doorstep: 'మెకానిక్ మీ దగ్గరికి వస్తారు',
    pickup: 'పికప్ మరియు డ్రాప్',
    finalTitle: '{garage} నుండి చివరి కొటేషన్',
    finalNote: 'అంచనా ₹{estimate}. పని మొదలుపెట్టడానికి ఆమోదించండి.',
    total: 'మొత్తం',
    approve: 'ఆమోదించు',
    decline: 'వద్దు',
    approved: 'ఆమోదించారు. {garage} పని మొదలుపెట్టారు.',
    declined: 'తిరస్కరించారు. ఏ పనీ చేయరు.',
    declinedVisit: 'తిరస్కరించారు. మీరు ₹{fee} విజిట్ ఫీజు మాత్రమే కట్టాలి.',
  },
};

/* ---------- appointment slots, spoken naturally ---------- */

const DAY_WORDS = {
  en: ['today', 'tomorrow', 'day after tomorrow'],
  hi: ['आज', 'कल', 'परसों'],
  kn: ['ಇಂದು', 'ನಾಳೆ', 'ನಾಡಿದ್ದು'],
  ta: ['இன்று', 'நாளை', 'நாளை மறுநாள்'],
  te: ['ఈరోజు', 'రేపు', 'ఎల్లుండి'],
};

const DAY_PARTS = {
  hi: ['सुबह', 'दोपहर', 'शाम'],
  kn: ['ಬೆಳಿಗ್ಗೆ', 'ಮಧ್ಯಾಹ್ನ', 'ಸಂಜೆ'],
  ta: ['காலை', 'மதியம்', 'மாலை'],
  te: ['ఉదయం', 'మధ్యాహ్నం', 'సాయంత్రం'],
};

const h12 = (h) => ((h + 11) % 12) + 1;
const ampm = (h) => (h < 12 ? 'am' : 'pm');
const dayPart = (h) => (h < 12 ? 0 : h < 16 ? 1 : 2);

/** "today, 4 to 6 pm" / "आज शाम 4 से 6 बजे" for a two-hour slot. */
function slotText(lang, dayOffset, startHour) {
  const end = startHour + 2;
  const day = (DAY_WORDS[lang] || DAY_WORDS.en)[Math.min(dayOffset, 2)];
  const part = DAY_PARTS[lang] ? DAY_PARTS[lang][dayPart(startHour)] : '';
  switch (lang) {
    case 'hi':
      return `${day} ${part} ${h12(startHour)} से ${h12(end)} बजे`;
    case 'kn':
      return `${day} ${part} ${h12(startHour)} ರಿಂದ ${h12(end)} ಗಂಟೆ`;
    case 'ta':
      return `${day} ${part} ${h12(startHour)} முதல் ${h12(end)} மணி வரை`;
    case 'te':
      return `${day} ${part} ${h12(startHour)} నుండి ${h12(end)} గంటల వరకు`;
    default: {
      const range =
        ampm(startHour) === ampm(end)
          ? `${h12(startHour)} to ${h12(end)} ${ampm(end)}`
          : `${h12(startHour)} ${ampm(startHour)} to ${h12(end)} ${ampm(end)}`;
      return `${day}, ${range}`;
    }
  }
}

/* ---------- helpers ---------- */

const fill = (template, values) =>
  template.replace(/\{(\w+)\}/g, (_, name) => (values[name] ?? '').toString());

/** Fill {placeholders} in a reply. Falls back to English for a missing key. */
function say(lang, key, values = {}) {
  const table = PHRASES[lang] || PHRASES.en;
  const text = fill(table[key] || PHRASES.en[key] || '', values);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Fill {placeholders} in message text. */
function msg(lang, key, values = {}) {
  const table = MESSAGES[lang] || MESSAGES.en;
  return fill(table[key] || MESSAGES.en[key] || '', values);
}

const getLanguage = (id) => LANGUAGES.find((l) => l.id === id) || LANGUAGES[0];

module.exports = { LANGUAGES, LANGUAGE_IDS, PHRASES, MESSAGES, say, msg, slotText, getLanguage };
