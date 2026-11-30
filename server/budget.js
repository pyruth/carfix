'use strict';

/**
 * Keeps a public demo link from spending more than planned.
 *
 *   - a daily number of calls that may use Claude and Sarvam (DAILY_AI_CALL_LIMIT)
 *   - when Sarvam or Claude reports that its credit is used up, the app stops
 *     using it until tomorrow, instead of failing on every call
 *
 * Every limit falls back to the free built-in rules and the browser's own
 * voice, and the caller is told why. Counts are kept in memory, so they start
 * again if the server restarts.
 */

const config = require('./config');

let clock = () => new Date();
let day = '';
let aiCalls = 0;
let perVisitor = new Map();
let sarvamUsedUp = false;
let claudeUsedUp = false;

function rollOver() {
  const today = clock().toISOString().slice(0, 10);
  if (today !== day) {
    day = today;
    aiCalls = 0;
    perVisitor = new Map();
    sarvamUsedUp = false;
    claudeUsedUp = false;
  }
}

/**
 * Reserve one paid call for today. Returns null when it is allowed, or why
 * not: 'daily_limit' (everyone's calls for today are used) or 'visitor_limit'
 * (this visitor has used their share).
 */
function takeCall(visitor = '') {
  rollOver();
  if (aiCalls >= config.dailyAiCallLimit) return 'daily_limit';
  const used = perVisitor.get(visitor) || 0;
  if (visitor && used >= config.dailyAiCallsPerVisitor) return 'visitor_limit';
  aiCalls += 1;
  if (visitor) perVisitor.set(visitor, used + 1);
  return null;
}

function markSarvamUsedUp() {
  rollOver();
  if (!sarvamUsedUp) console.warn('[budget] Sarvam credit is used up; using the browser voice until tomorrow');
  sarvamUsedUp = true;
}

function markClaudeUsedUp() {
  rollOver();
  if (!claudeUsedUp) console.warn('[budget] Claude credit or spend limit is used up; using the built-in rules until tomorrow');
  claudeUsedUp = true;
}

/** What is available right now, for new calls and for the page. */
function status() {
  rollOver();
  const callsLeft = Math.max(0, config.dailyAiCallLimit - aiCalls);
  return {
    callsLeft,
    voice: !config.sarvamEnabled ? 'off' : sarvamUsedUp ? 'used_up' : callsLeft ? 'on' : 'daily_limit',
    brain: !config.claudeEnabled ? 'off' : claudeUsedUp ? 'used_up' : callsLeft ? 'on' : 'daily_limit',
  };
}

const sarvamAvailable = () => config.sarvamEnabled && (rollOver(), !sarvamUsedUp);
const claudeAvailable = () => config.claudeEnabled && (rollOver(), !claudeUsedUp);

module.exports = {
  takeCall,
  markSarvamUsedUp,
  markClaudeUsedUp,
  status,
  sarvamAvailable,
  claudeAvailable,
  setClock: (fn) => {
    clock = fn;
  },
  reset: () => {
    day = '';
    rollOver();
  },
};
