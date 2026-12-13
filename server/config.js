'use strict';

/**
 * All settings come from environment variables. Keys are read here and stay
 * on the server: nothing in this file is ever sent to the browser.
 *
 * A local `.env` file is loaded if present (it is git-ignored). On a host,
 * set the same variables as secrets in the host's dashboard instead.
 */

const fs = require('node:fs');
const path = require('node:path');

const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envFile); // does not override variables that are already set
  } catch (err) {
    console.warn(`[config] could not read .env: ${err.message}`);
  }
}

const str = (name, fallback = '') => (process.env[name] || '').trim() || fallback;
const num = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EVENT = /^(1|true|yes)$/i.test(str('EVENT_MODE'));

const config = {
  port: num('PORT', 3000),
  brand: str('BRAND_NAME', 'CarFix'),
  trustProxy: /^(1|true|yes)$/i.test(str('TRUST_PROXY')),

  // Claude: understands the caller and writes follow-up questions.
  // (Prefixed names, so they never clash with variables other tools set.)
  anthropicKey: str('ANTHROPIC_API_KEY'),
  claudeModel: str('CARFIX_CLAUDE_MODEL', 'claude-opus-5-5'),
  // The languages calls run in (CARFIX_LANGUAGES, default English, Hindi and Tamil). Others are
  // recognised, told once which ones we speak, and the call stays in the one it was in.
  languages: str('CARFIX_LANGUAGES', 'en,hi,ta').split(',').map((x) => x.trim()).filter(Boolean),
  // The app's developer panel (?dev=1): a call's events, timings and decisions on the caller's own page.
  devPanel: /^(1|true|yes|on)$/i.test(str('CARFIX_DEV_PANEL')),
  claudeCompact: /^(1|true|yes|on)$/i.test(str('CARFIX_CLAUDE_COMPACT')), // short field names, long texts only when needed
  claudeEffort: EFFORTS.includes(str('CARFIX_CLAUDE_EFFORT')) ? str('CARFIX_CLAUDE_EFFORT') : 'low',
  claudeTimeoutMs: num('CARFIX_CLAUDE_TIMEOUT_MS', 12000),
  // Off by default. On: a turn the rules understand fully and surely (one clear
  // repair job, a known car or area, a clear yes/no/time) does not wait for Claude.
  fastRules: /^(1|true|yes)$/i.test(str('CARFIX_FAST_RULES')),
  // On unless set to 0/false/no/off. On the voice socket, a turn that will wait for
  // Claude first says a short fixed line ("Okay, one moment.") so the caller hears something at once.
  thinkingAck: !/^(0|false|no|off)$/i.test(str('CARFIX_THINKING_ACK', 'true')),

  // The cities CarFix books visits in (catalogue ids, comma-separated). Every other
  // city in the catalogue is still recognised by name, and the caller is told we are
  // not there yet (and saved to the "not serviceable" list).
  serviceCities: str('CARFIX_SERVICE_CITIES', 'bengaluru').toLowerCase().split(',').map((c) => c.trim()).filter(Boolean),

  // Sarvam: listens (speech to text) and speaks (text to speech).
  sarvamKey: str('SARVAM_API_KEY'),
  sarvamBaseUrl: str('SARVAM_BASE_URL', 'https://api.sarvam.ai').replace(/\/+$/, ''),
  sttModel: str('SARVAM_STT_MODEL', 'saaras:v4'),
  // Optional: one model and voice for every language. Normally each language
  // uses its own recommended voice (see server/speech.js).
  ttsModel: str('SARVAM_TTS_MODEL'),
  ttsSpeaker: str('SARVAM_TTS_SPEAKER'),
  sarvamTimeoutMs: num('SARVAM_TIMEOUT_MS', 15000),

  // Google: gemini-transcribe-live-1 as the voice socket's ears, Sarvam behind it
  // (server/voice/ears-google.js, ears-chain.js). CARFIX_STT: 'google,sarvam' (the default
  // when GEMINI_API_KEY is set), 'sarvam' (no key: always this) or 'google'.
  geminiKey: str('GEMINI_API_KEY'),
  stt: str('CARFIX_STT', str('GEMINI_API_KEY') ? 'google,sarvam' : 'sarvam').toLowerCase(),
  sttGoogleModel: str('CARFIX_STT_GOOGLE_MODEL', 'gemini-transcribe-live-1'),

  // Protects the keys' credits when the live link is public. EVENT_MODE is for
  // a demo day or judging: many people share one Wi-Fi (one IP address), so
  // per-visitor limits are lifted and request limits raised; the daily cap and
  // the providers' own credit limits still protect the spend.
  eventMode: EVENT,
  dailyAiCallLimit: num('DAILY_AI_CALL_LIMIT', EVENT ? 250 : 30),
  dailyAiCallsPerVisitor: num('DAILY_AI_CALLS_PER_VISITOR', EVENT ? 250 : 5), // so one visitor cannot use up everyone's calls
  rateLimitScale: num('RATE_LIMIT_SCALE', EVENT ? 10 : 1), // multiplies the per-IP request limits in limits.js
  maxTurns: num('MAX_TURNS_PER_CALL', EVENT ? 30 : 20), // a call cannot run on and on
  maxListenSec: num('MAX_LISTEN_SEC_PER_CALL', EVENT ? 300 : 120), // Sarvam listening per call; then the browser's voice
  logTurns: process.env.LOG_TURNS ? /^(1|true|yes)$/i.test(process.env.LOG_TURNS) : process.env.NODE_ENV !== 'production',

  // On demand (server/ondemand/). Every dispatch wait (waves, the pick window, bot
  // answers) is divided by this: 6 runs the whole demo in about 3 minutes.
  odDemoSpeed: Math.max(1, num('CARFIX_OD_DEMO_SPEED', 1)),
  // POST /api/od/dev/replay and the screens' ?fixture= (off in production unless set to on).
  odDevTools: /^(1|true|yes|on)$/i.test(str('CARFIX_OD_DEV_TOOLS', process.env.NODE_ENV === 'production' ? 'off' : 'on')),

  // Bookings, customers and call history. A file on disk; ':memory:' keeps nothing.
  databaseFile: str('DATABASE_FILE', path.join(__dirname, '..', 'db', 'carfix.sqlite')),
  // The service desk and mechanic screens ask for this. Empty: open (only for your own machine).
  // Only used when Supabase is not configured: with Supabase, staff sign in by email.
  staffPasscode: str('STAFF_PASSCODE'),

  // Supabase: where all data lives, and the staff sign-in (server/supabase.js).
  // The URL and publishable key are not secret; the secret key only ever stays here.
  supabaseUrl: str('SUPABASE_URL').replace(/\/+$/, ''),
  supabasePublishableKey: str('SUPABASE_PUBLISHABLE_KEY'),
  supabaseSecretKey: str('SUPABASE_SECRET_KEY'),
  supabaseTimeoutMs: num('SUPABASE_TIMEOUT_MS', 10000),
  supabaseRetryMs: num('SUPABASE_RETRY_MS', 1000), // the first wait before a failed write is sent again; doubles up to a minute
};

config.claudeEnabled = Boolean(config.anthropicKey);
config.sarvamEnabled = Boolean(config.sarvamKey);
// All three are needed: the secret key reads and writes the tables, the publishable key signs staff in.
config.supabaseEnabled = Boolean(config.supabaseUrl && config.supabaseSecretKey && config.supabasePublishableKey);

module.exports = config;
