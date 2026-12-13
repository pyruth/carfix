'use strict';

/**
 * Hold and merge. Speech-to-text "finals" are pieces of what the caller says,
 * not whole turns: someone who says "the engine is making noise and ... the AC
 * too" pauses after "and", and that pause must not end their turn.
 *
 * After each piece the merger waits before handing the turn on:
 *   - a short hold (350 ms) after a piece that sounds finished;
 *   - a long hold (1,400 ms) after one that ends in a joining word or a filler
 *     ("and", "also", "um", "aur", "mattu", "aana", "inka"...) or a comma, or
 *     that is a single word which is not a whole answer by itself. "Yes",
 *     "illa", "sari", "2019" are whole answers; "Swift" or "brake" may not be.
 * A new piece or new speech during the hold extends it. If the caller keeps
 * talking with no new piece, the turn is handed on after holds.speaking (8 s),
 * unless words are still being recognised (activity(), on every partial): a
 * long description keeps merging for as long as the caller keeps talking.
 * There is no cap on a turn's length here; trimTurnText() shortens only the
 * text handed onward, past 1,500 characters.
 *
 *   const m = createTurnMerger({ clock, onTurn, holds: { short, long, speaking }, fastAnswers });
 *     fastAnswers: a lone yes/no word or bare number is handed on at once (no short hold)
 *   m.segment(text, lang)   a final piece from speech to text
 *   m.speechStart()         voice detected
 *   m.speechEnd()           voice stopped
 *   m.activity()            words are still being recognised (a partial): hold on
 *   m.flush()               hand on whatever is held now (returns the turn or null)
 *   m.cancel()              drop whatever is held (the call ended)
 *   m.peek()                { text, lang } held so far, or null
 *
 * onTurn({ text, lang, segments }) gets the merged turn. Typed text does not
 * come through here.
 */

const realClock = { now: () => Date.now(), setTimeout, clearTimeout };

const DEFAULT_HOLDS = { short: 350, long: 1400, speaking: 8000 };

// Words a sentence does not end on: joining words, fillers, and (for the
// verb-final Indian languages) postpositions. Native script and romanised.
const CONNECTORS = new Set(
  [
    // English
    'and', 'also', 'but', 'or', 'so', 'because', 'cause', 'cuz', 'then', 'plus', 'with', 'like', 'if',
    'the', 'a', 'an', 'my', 'of', 'to', 'for', 'actually', 'basically',
    'um', 'umm', 'uh', 'uhh', 'uhm', 'hmm', 'hm', 'er', 'erm', 'mm', 'mmm', 'aa', 'aaa',
    // Hindi
    'aur', 'bhi', 'lekin', 'par', 'magar', 'toh', 'ki', 'ka', 'ke', 'ko', 'se', 'mein', 'ya', 'phir', 'matlab',
    'jaise', 'kyunki', 'kyonki', 'waise', 'wo', 'woh',
    'और', 'भी', 'लेकिन', 'पर', 'मगर', 'तो', 'कि', 'की', 'का', 'के', 'को', 'से', 'में', 'या', 'फिर', 'मतलब',
    'जैसे', 'क्योंकि', 'वो', 'अं', 'उम', 'हम्म',
    // Kannada
    'mattu', 'matte', 'inna', 'innu', 'aamele', 'amele', 'adre', 'aadare', 'andre', 'athava', 'yaakandre', 'haagu', 'hagu',
    'ಮತ್ತು', 'ಮತ್ತೆ', 'ಇನ್ನು', 'ಇನ್ನ', 'ಆಮೇಲೆ', 'ಆದರೆ', 'ಆದ್ರೆ', 'ಅಂದ್ರೆ', 'ಅಥವಾ', 'ಯಾಕಂದ್ರೆ', 'ಹಾಗೂ', 'ಅಂ',
    // Tamil
    'aana', 'apram', 'aprom', 'apparam', 'appuram', 'appo', 'matrum', 'athanaala', 'ennana', 'illana',
    'ஆனா', 'ஆனால்', 'அப்புறம்', 'அப்போ', 'மற்றும்', 'அதனால', 'அதனால்', 'என்னன்னா', 'இல்லன்னா', 'ம்ம்',
    // Telugu
    'inka', 'inkaa', 'mariyu', 'kaani', 'taruvata', 'tarvata', 'ante', 'leda', 'endukante', 'malli',
    'ఇంకా', 'మరియు', 'కానీ', 'తరువాత', 'తర్వాత', 'అంటే', 'లేదా', 'ఎందుకంటే', 'మళ్ళీ', 'అం',
  ].map((w) => w.normalize('NFC')),
);

// One-word replies that are a whole answer, so they get the short hold.
const WHOLE_ANSWERS = new Set(
  [
    'yes', 'yeah', 'yep', 'yup', 'no', 'nope', 'nah', 'ok', 'okay', 'sure', 'fine', 'correct', 'right', 'done',
    'thanks', 'bye', 'hello', 'hi', 'cancel', 'stop', 'help', 'emergency',
    'haan', 'han', 'haa', 'ji', 'nahi', 'nahin', 'theek', 'thik', 'sahi', 'bilkul',
    'हाँ', 'हां', 'जी', 'नहीं', 'ठीक', 'सही', 'बिल्कुल', 'हेलो', 'हैलो',
    'howdu', 'haudu', 'illa', 'beda', 'sari', 'seri',
    'ಹೌದು', 'ಇಲ್ಲ', 'ಬೇಡ', 'ಸರಿ', 'ಹಲೋ',
    'aama', 'aamam', 'amam', 'venda', 'vendaam',
    'ஆமா', 'ஆம்', 'இல்ல', 'இல்லை', 'சரி', 'வேண்டாம்', 'ஹலோ',
    'avunu', 'ledu', 'sare', 'vaddu',
    'అవును', 'లేదు', 'సరే', 'వద్దు', 'హలో',
  ].map((w) => w.normalize('NFC')),
);

// A plain yes or no in one word: with fastAnswers on, handed on with no hold at all.
const YES_NO = new Set(
  [
    'yes', 'yeah', 'yep', 'yup', 'no', 'nope', 'nah', 'ok', 'okay', 'sure',
    'haan', 'han', 'haa', 'ji', 'nahi', 'nahin', 'theek', 'thik',
    'हाँ', 'हां', 'जी', 'नहीं', 'ठीक',
    'howdu', 'haudu', 'illa', 'beda', 'sari', 'seri', 'ಹೌದು', 'ಇಲ್ಲ', 'ಬೇಡ', 'ಸರಿ',
    'aama', 'aamam', 'amam', 'venda', 'vendaam', 'ஆமா', 'ஆம்', 'இல்ல', 'இல்லை', 'சரி', 'வேண்டாம்',
    'avunu', 'ledu', 'sare', 'vaddu', 'అవును', 'లేదు', 'సరే', 'వద్దు',
  ].map((w) => w.normalize('NFC')),
);

const wordsOf = (text) => text.normalize('NFC').toLowerCase().match(/[\p{L}\p{M}\p{N}']+/gu) || [];

/**
 * True for an answer that is complete on its own and cannot be the start of a
 * longer sentence: one yes or no word, or a bare number ("yes", "illa", "2019").
 */
function isQuickAnswer(text) {
  const words = wordsOf(String(text || ''));
  return words.length === 1 && (YES_NO.has(words[0]) || /^\p{N}+$/u.test(words[0]));
}

/** True when a piece sounds like the caller has more to say. */
function soundsUnfinished(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  const words = wordsOf(t);
  if (!words.length) return false;
  // A joining word wins over punctuation: speech to text often puts a full
  // stop at every pause, even after "and".
  if (CONNECTORS.has(words[words.length - 1])) return true;
  if (/(,|;|:|-|–|—|…|\.\.\.)$/.test(t)) return true;
  if (words.length === 1 && !WHOLE_ANSWERS.has(words[0]) && !/^\p{N}+$/u.test(words[0])) return true;
  return false;
}

// isWhole(text): optional; true when the text fully answers the question being asked ("Creta" to
// "Which car is it?"), so a one-word answer does not wait the long hold.
function createTurnMerger({ clock = realClock, onTurn, holds = {}, fastAnswers = false, isWhole = null } = {}) {
  const h = { ...DEFAULT_HOLDS, ...holds };
  let pieces = [];
  let timer = null;
  let speaking = false;
  let hold = h.short;

  const stop = () => {
    if (timer) clock.clearTimeout(timer);
    timer = null;
  };
  const wait = (ms) => {
    stop();
    timer = clock.setTimeout(flush, ms);
  };

  function peek() {
    if (!pieces.length) return null;
    const withLang = pieces.filter((p) => p.lang);
    return { text: pieces.map((p) => p.text).join(' '), lang: withLang.length ? withLang[withLang.length - 1].lang : null };
  }

  function flush() {
    stop();
    const turn = peek();
    if (!turn) return null;
    turn.segments = pieces.length;
    pieces = [];
    if (onTurn) onTurn(turn);
    return turn;
  }

  function segment(text, lang = null) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (t) {
      pieces.push({ text: t, lang: lang || null });
      hold = soundsUnfinished(t) ? h.long : h.short;
      if (hold === h.long && isWhole && pieces.length === 1 && !/(,|;|:|-|–|—|…)$/.test(t)) {
        try {
          if (isWhole(t)) hold = h.short;
        } catch {
          /* a hint only */
        }
      }
      // A lone "yes" or "2019" with nothing held before it: no hold (still after this
      // tick, so the caller's own final goes out with this turn's number first).
      if (fastAnswers && pieces.length === 1 && isQuickAnswer(t)) hold = 0;
    }
    if (!pieces.length) return; // an empty final with nothing held: nothing to do
    wait(speaking ? h.speaking : hold);
  }

  function speechStart() {
    speaking = true;
    if (pieces.length) wait(h.speaking); // still talking: hold on
  }

  function speechEnd() {
    speaking = false;
    if (pieces.length) wait(hold);
  }

  function activity() {
    if (speaking && pieces.length) wait(h.speaking); // still talking, and saying words
  }

  function cancel() {
    stop();
    pieces = [];
  }

  return { segment, speechStart, speechEnd, activity, flush, cancel, peek };
}

/**
 * A very long turn, shortened for the dialogue: unchanged up to maxChars; past it,
 * the first part (how the caller began) and the last part (where they ended up),
 * cut at word boundaries and joined with " … ". The result is at most maxChars.
 */
function trimTurnText(text, maxChars = 1500) {
  const t = String(text || '');
  if (!(maxChars > 0) || t.length <= maxChars) return t;
  const room = maxChars - 3; // " … "
  const headLen = Math.floor(room / 3);
  const tailLen = room - headLen;
  let head = t.slice(0, headLen);
  const cut = head.lastIndexOf(' ');
  if (cut > headLen / 2) head = head.slice(0, cut);
  let tail = t.slice(t.length - tailLen);
  const start = tail.indexOf(' ');
  if (start >= 0 && start < tailLen / 2) tail = tail.slice(start + 1);
  return `${head.trim()} … ${tail.trim()}`;
}

module.exports = { createTurnMerger, soundsUnfinished, isQuickAnswer, trimTurnText, DEFAULT_HOLDS };
