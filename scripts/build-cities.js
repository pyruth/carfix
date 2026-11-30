'use strict';

/**
 * Builds the sample city data in server/data/catalogue.json:
 * 10 cities, their areas, and about 12 sample garages in each.
 *
 *   node scripts/build-cities.js
 *
 * SAMPLE DATA ONLY. Garage names are made up from area names and common
 * garage-name words; ratings, prices and visit times are generated, not real.
 * Running it again gives the same result (no randomness).
 */

const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', 'server', 'data', 'catalogue.json');
const catalogue = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const LANGS = ['hi', 'kn', 'ta', 'te'];

// name in English, then Hindi, Kannada, Tamil, Telugu; extra spellings after.
const CITIES = [
  { id: 'bengaluru', price: 1.05, n: ['Bengaluru', 'बेंगलुरु', 'ಬೆಂಗಳೂರು', 'பெங்களூரு', 'బెంగళూరు'], also: ['bangalore', 'bengaluru', 'banglore', 'बैंगलोर', 'பெங்களூர்'] },
  { id: 'chennai', price: 1.0, n: ['Chennai', 'चेन्नई', 'ಚೆನ್ನೈ', 'சென்னை', 'చెన్నై'], also: ['chennai', 'madras'] },
  { id: 'hyderabad', price: 1.0, n: ['Hyderabad', 'हैदराबाद', 'ಹೈದರಾಬಾದ್', 'ஹைதராபாத்', 'హైదరాబాద్'], also: ['hyderabad', 'hydrabad', 'secunderabad'] },
  { id: 'mumbai', price: 1.15, n: ['Mumbai', 'मुंबई', 'ಮುಂಬೈ', 'மும்பை', 'ముంబై'], also: ['mumbai', 'bombay', 'thane', 'navi mumbai'] },
  { id: 'delhi', price: 1.12, n: ['Delhi NCR', 'दिल्ली', 'ದೆಹಲಿ', 'டெல்லி', 'ఢిల్లీ'], also: ['delhi', 'new delhi', 'ncr', 'noida', 'gurgaon', 'gurugram', 'नई दिल्ली', 'देहली'] },
  { id: 'pune', price: 1.0, n: ['Pune', 'पुणे', 'ಪುಣೆ', 'புனே', 'పుణె'], also: ['pune', 'poona'] },
  { id: 'kolkata', price: 0.95, n: ['Kolkata', 'कोलकाता', 'ಕೋಲ್ಕತ್ತಾ', 'கொல்கத்தா', 'కోల్‌కతా'], also: ['kolkata', 'calcutta', 'howrah'] },
  { id: 'ahmedabad', price: 0.95, n: ['Ahmedabad', 'अहमदाबाद', 'ಅಹಮದಾಬಾದ್', 'அகமதாபாத்', 'అహ్మదాబాద్'], also: ['ahmedabad', 'amdavad'] },
  { id: 'coimbatore', price: 0.9, n: ['Coimbatore', 'कोयंबटूर', 'ಕೊಯಮತ್ತೂರು', 'கோயம்புத்தூர்', 'కోయంబత్తూరు'], also: ['coimbatore', 'kovai', 'கோவை'] },
  { id: 'kochi', price: 0.95, n: ['Kochi', 'कोच्चि', 'ಕೊಚ್ಚಿ', 'கொச்சி', 'కొచ్చి'], also: ['kochi', 'cochin', 'ernakulam', 'எர்ணாகுளம்'] },
];

// Areas outside Bengaluru (Bengaluru keeps the areas already in the file).
const AREAS = {
  chennai: [
    ['Anna Nagar', 'अन्ना नगर', 'ಅಣ್ಣಾ ನಗರ', 'அண்ணா நகர்', 'అన్నా నగర్', 'anna nagar', 'annanagar'],
    ['T Nagar', 'टी नगर', 'ಟಿ ನಗರ', 'தி நகர்', 'టి నగర్', 't nagar', 'tnagar', 'டி நகர்', 'தி. நகர்'],
    ['Velachery', 'वेलाचेरी', 'ವೆಳಚೇರಿ', 'வேளச்சேரி', 'వేళచ్చేరి', 'velachery', 'velacheri'],
    ['Adyar', 'अड्यार', 'ಅಡ್ಯಾರ್', 'அடையாறு', 'అడయార్', 'adyar', 'அடையார்'],
    ['Tambaram', 'तांबरम', 'ತಾಂಬರಂ', 'தாம்பரம்', 'తాంబరం', 'tambaram'],
    ['Porur', 'पोरूर', 'ಪೋರೂರು', 'போரூர்', 'పోరూర్', 'porur'],
    ['Mylapore', 'मायलापुर', 'ಮೈಲಾಪುರ', 'மயிலாப்பூர்', 'మైలాపూర్', 'mylapore', 'mylapur'],
    ['OMR', 'ओएमआर', 'ಒಎಂಆರ್', 'ஓஎம்ஆர்', 'ఓఎంఆర్', 'omr', 'old mahabalipuram road'],
  ],
  hyderabad: [
    ['Kukatpally', 'कूकटपल्ली', 'ಕೂಕಟ್‌ಪಲ್ಲಿ', 'கூகட்பள்ளி', 'కూకట్‌పల్లి', 'kukatpally', 'kukatpalli', 'కూకట్పల్లి'],
    ['Gachibowli', 'गच्चीबावली', 'ಗಚ್ಚಿಬೌಲಿ', 'கச்சிபௌலி', 'గచ్చిబౌలి', 'gachibowli'],
    ['Madhapur', 'माधापुर', 'ಮಾದಾಪುರ', 'மாதாப்பூர்', 'మాదాపూర్', 'madhapur', 'madapur'],
    ['Banjara Hills', 'बंजारा हिल्स', 'ಬಂಜಾರಾ ಹಿಲ್ಸ್', 'பஞ்சாரா ஹில்ஸ்', 'బంజారా హిల్స్', 'banjara hills'],
    ['Ameerpet', 'अमीरपेट', 'ಅಮೀರ್‌ಪೇಟ್', 'அமீர்பேட்', 'అమీర్‌పేట్', 'ameerpet', 'అమీర్పేట్'],
    ['LB Nagar', 'एलबी नगर', 'ಎಲ್‌ಬಿ ನಗರ', 'எல்பி நகர்', 'ఎల్బీ నగర్', 'lb nagar', 'l b nagar'],
    ['Kondapur', 'कोंडापुर', 'ಕೊಂಡಾಪುರ', 'கொண்டாப்பூர்', 'కొండాపూర్', 'kondapur'],
    ['Dilsukhnagar', 'दिलसुखनगर', 'ದಿಲ್‌ಸುಖ್‌ನಗರ', 'தில்சுக்நகர்', 'దిల్‌సుఖ్‌నగర్', 'dilsukhnagar', 'dilsuknagar'],
  ],
  mumbai: [
    ['Andheri', 'अंधेरी', 'ಅಂಧೇರಿ', 'அந்தேரி', 'అంధేరి', 'andheri'],
    ['Bandra', 'बांद्रा', 'ಬಾಂದ್ರಾ', 'பாந்த்ரா', 'బాంద్రా', 'bandra'],
    ['Powai', 'पवई', 'ಪವಾಯಿ', 'பவாய்', 'పవాయ్', 'powai'],
    ['Thane', 'ठाणे', 'ಥಾಣೆ', 'தானே', 'థానే', 'thane'],
    ['Borivali', 'बोरीवली', 'ಬೋರಿವಲಿ', 'போரிவலி', 'బోరివలి', 'borivali', 'borivli'],
    ['Dadar', 'दादर', 'ದಾದರ್', 'தாதர்', 'దాదర్', 'dadar'],
    ['Navi Mumbai', 'नवी मुंबई', 'ನವಿ ಮುಂಬೈ', 'நவி மும்பை', 'నవీ ముంబై', 'navi mumbai', 'vashi'],
    ['Chembur', 'चेंबूर', 'ಚೆಂಬೂರ್', 'செம்பூர்', 'చెంబూర్', 'chembur'],
  ],
  delhi: [
    ['Karol Bagh', 'करोल बाग', 'ಕರೋಲ್ ಬಾಗ್', 'கரோல் பாக்', 'కరోల్ బాగ్', 'karol bagh', 'karolbagh'],
    ['Dwarka', 'द्वारका', 'ದ್ವಾರಕಾ', 'துவாரகா', 'ద్వారకా', 'dwarka'],
    ['Lajpat Nagar', 'लाजपत नगर', 'ಲಜಪತ್ ನಗರ', 'லஜ்பத் நகர்', 'లాజ్‌పత్ నగర్', 'lajpat nagar'],
    ['Rohini', 'रोहिणी', 'ರೋಹಿಣಿ', 'ரோஹிணி', 'రోహిణి', 'rohini'],
    ['Noida', 'नोएडा', 'ನೋಯ್ಡಾ', 'நொய்டா', 'నోయిడా', 'noida'],
    ['Gurugram', 'गुरुग्राम', 'ಗುರುಗ್ರಾಮ', 'குருகிராம்', 'గురుగ్రామ్', 'gurugram', 'gurgaon', 'गुड़गांव'],
    ['Saket', 'साकेत', 'ಸಾಕೇತ್', 'சாகேத்', 'సాకేత్', 'saket'],
    ['Janakpuri', 'जनकपुरी', 'ಜನಕಪುರಿ', 'ஜனக்புரி', 'జనక్‌పురి', 'janakpuri'],
  ],
  pune: [
    ['Kothrud', 'कोथरूड', 'ಕೋಥರೂಡ್', 'கோத்ரூட்', 'కోత్రూడ్', 'kothrud'],
    ['Hinjewadi', 'हिंजवडी', 'ಹಿಂಜವಾಡಿ', 'ஹிஞ்சேவாடி', 'హింజేవాడి', 'hinjewadi', 'hinjawadi'],
    ['Wakad', 'वाकड', 'ವಾಕಡ್', 'வாகட்', 'వాకడ్', 'wakad'],
    ['Viman Nagar', 'विमान नगर', 'ವಿಮಾನ್ ನಗರ', 'விமான் நகர்', 'విమాన్ నగర్', 'viman nagar'],
    ['Hadapsar', 'हडपसर', 'ಹಡಪ್ಸರ್', 'ஹடப்சர்', 'హడప్సర్', 'hadapsar'],
    ['Baner', 'बाणेर', 'ಬಾಣೇರ್', 'பானேர்', 'బానేర్', 'baner'],
    ['Pimpri', 'पिंपरी', 'ಪಿಂಪ್ರಿ', 'பிம்ப்ரி', 'పింప్రి', 'pimpri', 'pimpri chinchwad'],
    ['Aundh', 'औंध', 'ಔಂಧ್', 'ஔந்த்', 'ఔంధ్', 'aundh'],
  ],
  kolkata: [
    ['Salt Lake', 'सॉल्ट लेक', 'ಸಾಲ್ಟ್ ಲೇಕ್', 'சால்ட் லேக்', 'సాల్ట్ లేక్', 'salt lake', 'bidhannagar'],
    ['Howrah', 'हावड़ा', 'ಹೌರಾ', 'ஹவுரா', 'హౌరా', 'howrah'],
    ['Park Street', 'पार्क स्ट्रीट', 'ಪಾರ್ಕ್ ಸ್ಟ್ರೀಟ್', 'பார்க் ஸ்ட்ரீட்', 'పార్క్ స్ట్రీట్', 'park street'],
    ['New Town', 'न्यू टाउन', 'ನ್ಯೂ ಟೌನ್', 'நியூ டவுன்', 'న్యూ టౌన్', 'new town', 'newtown', 'rajarhat'],
    ['Behala', 'बेहाला', 'ಬೆಹಾಲಾ', 'பெஹாலா', 'బెహాలా', 'behala'],
    ['Dum Dum', 'दमदम', 'ದಮ್ ದಮ್', 'டம் டம்', 'డమ్ డమ్', 'dum dum', 'dumdum'],
    ['Ballygunge', 'बालीगंज', 'ಬಾಲಿಗಂಜ್', 'பாலிகஞ்ச்', 'బాలీగంజ్', 'ballygunge'],
    ['Garia', 'गड़िया', 'ಗರಿಯಾ', 'கரியா', 'గరియా', 'garia'],
  ],
  ahmedabad: [
    ['Navrangpura', 'नवरंगपुरा', 'ನವರಂಗಪುರ', 'நவ்ரங்புரா', 'నవరంగ్‌పురా', 'navrangpura'],
    ['Satellite', 'सैटेलाइट', 'ಸ್ಯಾಟಲೈಟ್', 'சேட்டிலைட்', 'శాటిలైట్', 'satellite'],
    ['Maninagar', 'मणिनगर', 'ಮಣಿನಗರ', 'மணிநகர்', 'మణినగర్', 'maninagar'],
    ['Bopal', 'बोपल', 'ಬೋಪಲ್', 'போபல்', 'బోపల్', 'bopal'],
    ['Vastrapur', 'वस्त्रापुर', 'ವಸ್ತ್ರಾಪುರ', 'வஸ்த்ராபூர்', 'వస్త్రాపూర్', 'vastrapur'],
    ['Chandkheda', 'चांदखेड़ा', 'ಚಾಂದ್‌ಖೇಡಾ', 'சாந்த்கேடா', 'చాంద్‌ఖేడా', 'chandkheda'],
    ['Naroda', 'नरोडा', 'ನರೋಡಾ', 'நரோடா', 'నరోడా', 'naroda'],
    ['Thaltej', 'थलतेज', 'ಥಲ್ತೇಜ್', 'தல்தேஜ்', 'థల్తేజ్', 'thaltej'],
  ],
  coimbatore: [
    ['RS Puram', 'आरएस पुरम', 'ಆರ್‌ಎಸ್ ಪುರಂ', 'ஆர்.எஸ். புரம்', 'ఆర్ఎస్ పురం', 'rs puram', 'r s puram', 'ஆர்எஸ் புரம்', 'ஆர் எஸ் புரம்'],
    ['Gandhipuram', 'गांधीपुरम', 'ಗಾಂಧಿಪುರಂ', 'காந்திபுரம்', 'గాంధీపురం', 'gandhipuram'],
    ['Peelamedu', 'पीलमेडु', 'ಪೀಳಮೇಡು', 'பீளமேடு', 'పీలమేడు', 'peelamedu'],
    ['Saibaba Colony', 'साईबाबा कॉलोनी', 'ಸಾಯಿಬಾಬಾ ಕಾಲೋನಿ', 'சாய்பாபா காலனி', 'సాయిబాబా కాలనీ', 'saibaba colony'],
    ['Singanallur', 'सिंगानल्लूर', 'ಸಿಂಗಾನಲ್ಲೂರು', 'சிங்காநல்லூர்', 'సింగానల్లూరు', 'singanallur'],
    ['Ukkadam', 'उक्कडम', 'ಉಕ್ಕಡಂ', 'உக்கடம்', 'ఉక్కడం', 'ukkadam'],
    ['Saravanampatti', 'सरवणमपट्टी', 'ಸರವಣಂಪಟ್ಟಿ', 'சரவணம்பட்டி', 'శరవణంపట్టి', 'saravanampatti'],
    ['Vadavalli', 'वडवल्ली', 'ವಡವಳ್ಳಿ', 'வடவள்ளி', 'వడవల్లి', 'vadavalli'],
  ],
  kochi: [
    ['Kakkanad', 'काक्कनाड', 'ಕಾಕ್ಕನಾಡ್', 'காக்கநாடு', 'కాక్కనాడ్', 'kakkanad'],
    ['Edappally', 'एडप्पल्ली', 'ಇಡಪ್ಪಳ್ಳಿ', 'இடப்பள்ளி', 'ఇడప్పల్లి', 'edappally', 'edapally'],
    ['Vyttila', 'वायटिला', 'ವೈಟ್ಟಿಲ', 'வைட்டிலா', 'వైట్టిల', 'vyttila', 'vytilla'],
    ['Kaloor', 'कलूर', 'ಕಲೂರು', 'கலூர்', 'కలూర్', 'kaloor'],
    ['Fort Kochi', 'फोर्ट कोच्चि', 'ಫೋರ್ಟ್ ಕೊಚ್ಚಿ', 'ஃபோர்ட் கொச்சி', 'ఫోర్ట్ కొచ్చి', 'fort kochi', 'fort cochin'],
    ['Aluva', 'अलुवा', 'ಆಲುವಾ', 'ஆலுவா', 'ఆలువా', 'aluva', 'alwaye'],
    ['Palarivattom', 'पालारिवट्टम', 'ಪಾಲಾರಿವಟ್ಟಂ', 'பாலாரிவட்டம்', 'పాలారివట్టం', 'palarivattom'],
    ['Thrippunithura', 'त्रिपुणितुरा', 'ತ್ರಿಪ್ಪುಣಿತ್ತುರ', 'திருப்பூணித்துறை', 'త్రిప్పునిత్తుర', 'thrippunithura', 'tripunithura'],
  ],
};

const SUFFIX = {
  'Auto Works': ['ऑटो वर्क्स', 'ಆಟೋ ವರ್ಕ್ಸ್', 'ஆட்டோ வொர்க்ஸ்', 'ఆటో వర్క్స్'],
  'Car Care': ['कार केयर', 'ಕಾರ್ ಕೇರ್', 'கார் கேர்', 'కార్ కేర్'],
  Motors: ['मोटर्स', 'ಮೋಟಾರ್ಸ್', 'மோட்டார்ஸ்', 'మోటార్స్'],
  Wheels: ['व्हील्स', 'ವೀಲ್ಸ್', 'வீல்ஸ்', 'వీల్స్'],
  Garage: ['गैराज', 'ಗ್ಯಾರೇಜ್', 'கேரேஜ்', 'గ్యారేజ్'],
  'Auto Hub': ['ऑटो हब', 'ಆಟೋ ಹಬ್', 'ஆட்டோ ஹப்', 'ఆటో హబ్'],
};
const SUFFIXES = Object.keys(SUFFIX);

// Common garage-name words, used in every city.
const COMMON = [
  ['Sri Balaji', 'श्री बालाजी', 'ಶ್ರೀ ಬಾಲಾಜಿ', 'ஸ்ரீ பாலாஜி', 'శ్రీ బాలాజీ', 'sri balaji', 'shri balaji', 'balaji'],
  ['Sai', 'साई', 'ಸಾಯಿ', 'சாய்', 'సాయి', 'sai'],
  ['Royal', 'रॉयल', 'ರಾಯಲ್', 'ராயல்', 'రాయల్', 'royal'],
  ['Metro', 'मेट्रो', 'ಮೆಟ್ರೋ', 'மெட்ரோ', 'మెట్రో', 'metro'],
];

/** A steady number in [0, 1) from a string, so the data never changes between runs. */
function seeded(text) {
  let h = 2166136261;
  for (const ch of text) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
  return (h % 10000) / 10000;
}
const pick = (list, key) => list[Math.floor(seeded(key) * list.length)];

function garage(cityId, prefix, suffix, zones, base) {
  const id = `${cityId}-${prefix[0]}-${suffix}`.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const name = { en: `${prefix[0]} ${suffix}` };
  LANGS.forEach((lang, i) => (name[lang] = `${prefix[i + 1]} ${SUFFIX[suffix][i]}`));
  return {
    id,
    city: cityId,
    rating: Math.round((4.1 + seeded(id + 'r') * 0.8) * 10) / 10,
    reviews: 120 + Math.floor(seeded(id + 'v') * 2900),
    priceFactor: Math.round((0.88 + seeded(id + 'p') * 0.27) * 100) / 100,
    leadHours: pick([2, 3, 4, 5, 6, 18, 20, 24], id + 'l'),
    zones,
    base,
    name,
    // What a caller may say to pick this garage ("book the Sai one").
    call: [prefix[0].toLowerCase(), ...prefix.slice(1, 5), ...prefix.slice(5)],
  };
}

// Cities.
catalogue.cities = CITIES.map((c) => ({
  id: c.id,
  name: { en: c.n[0], hi: c.n[1], kn: c.n[2], ta: c.n[3], te: c.n[4] },
  priceFactor: c.price,
  aliases: [...new Set([c.n[0].toLowerCase(), ...c.n.slice(1), ...c.also])],
}));

// Areas: Bengaluru's existing ones get their city; other cities are added.
const blr = catalogue.areas.filter((a) => !a.city || a.city === 'bengaluru').map((a) => ({ ...a, city: 'bengaluru' }));
const others = [];
for (const [cityId, list] of Object.entries(AREAS)) {
  for (const a of list) others.push({ name: a[0], zone: null, city: cityId, aliases: [...new Set([...a.slice(5), ...a.slice(1, 5)])] });
}
catalogue.areas = [...blr, ...others];

// Garages: Bengaluru keeps its original seven; every city gets area-named and common-named ones.
const original = catalogue.garages.filter((g) => !g.city || g.city === 'bengaluru').filter((g) => !g.id.includes('-')).map((g) => ({ ...g, city: 'bengaluru' }));
const made = [];
for (const c of CITIES) {
  if (c.id !== 'bengaluru') {
    AREAS[c.id].forEach((a, i) => made.push(garage(c.id, a, SUFFIXES[i % SUFFIXES.length], [], a[0])));
  }
  COMMON.forEach((p, i) => made.push(garage(c.id, p, SUFFIXES[(i * 2 + c.id.length) % SUFFIXES.length], c.id === 'bengaluru' ? ['north', 'south', 'east', 'west', 'central'] : [], c.n[0])));
}
catalogue.garages = [...original, ...made];
catalogue._note = 'SAMPLE DATA ONLY. Garages, ratings and prices are invented for the prototype. They are not real businesses or real quotes. Cities, areas and generated garages come from scripts/build-cities.js.';

// Rewrite only these arrays, one entry per line, so the rest of the file keeps its layout.
let text = fs.readFileSync(FILE, 'utf8');
const block = (key, list) => `"${key}": [\n${list.map((x) => `    ${JSON.stringify(x)}`).join(',\n')}\n  ]`;
function replaceArray(key, list) {
  const start = text.indexOf(`"${key}": [`);
  if (start < 0) {
    // Not there yet: add it before "jobs".
    const at = text.indexOf('"jobs": [');
    text = `${text.slice(0, at)}${block(key, list)},\n  ${text.slice(at)}`;
    return;
  }
  let depth = 0;
  let i = text.indexOf('[', start);
  for (; i < text.length; i++) {
    if (text[i] === '[') depth++;
    else if (text[i] === ']' && --depth === 0) break;
  }
  text = text.slice(0, start) + block(key, list) + text.slice(i + 1);
}
replaceArray('cities', catalogue.cities);
replaceArray('areas', catalogue.areas);
replaceArray('garages', catalogue.garages);
text = text.replace(/"_note": "[^"]*"/, `"_note": ${JSON.stringify(catalogue._note)}`);
JSON.parse(text); // must still be valid JSON
fs.writeFileSync(FILE, text);
console.log(`${catalogue.cities.length} cities, ${catalogue.areas.length} areas, ${catalogue.garages.length} garages`);
