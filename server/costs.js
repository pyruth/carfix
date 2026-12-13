'use strict';

/**
 * What each call cost in AI services, from what the call counted:
 *
 *   Claude    tokens read from the saved prompt, new tokens in, tokens
 *             written to the saved prompt, tokens out (billed in dollars)
 *   Sarvam    seconds of caller audio heard, letters of reply spoken
 *
 * Prices checked 13 December 2026 on anthropic.com and sarvam.ai. Dollars
 * are shown in rupees at USD_INR. Before GST.
 */

const config = require('./config');

const USD_INR = 88;
const CHECKED = '13 December 2026';

// Dollars per million tokens. Writing to the saved prompt costs 1.25x input.
const CLAUDE_PRICES = {
  'claude-opus-5-5': { name: 'Claude Opus 5.5', input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { name: 'Claude Sonnet 5.5', input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-haiku-5-5': { name: 'Claude Haiku 5.5', input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  'claude-fable-5-2': { name: 'Claude Fable 5.2', input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
};
const HAIKU = CLAUDE_PRICES['claude-haiku-5-5'];

// Rupees. Listening per hour of audio; speaking per 1,000 letters.
const SARVAM = { listenPerHour: 30, speakPer1000: { 'bulbul:v4-flash': 2, 'bulbul:v3': 3 } };

const claudePrice = (model = config.claudeModel) => CLAUDE_PRICES[model] || CLAUDE_PRICES['claude-opus-5-5'];

/** Dollars for some Claude tokens: { input, cacheRead, cacheWrite, output }. */
function claudeUsd(tokens = {}, price = claudePrice()) {
  return (
    ((tokens.input || 0) * price.input + (tokens.cacheRead || 0) * price.cacheRead + (tokens.cacheWrite || 0) * price.cacheWrite + (tokens.output || 0) * price.output) / 1e6
  );
}

/**
 * Rupees for one call's AI use, split by service. `usage` is a call's desk view `usage`.
 * `model` prices Claude with that model instead of config.claudeModel (the on-demand
 * agent reads with its own model, Haiku by default).
 */
function callCost(usage = {}, { model } = {}) {
  const claude = claudeUsd(usage.claude || {}, claudePrice(model || undefined)) * USD_INR;
  const listening = ((usage.listenSec || 0) / 3600) * SARVAM.listenPerHour;
  const speaking = Object.entries(usage.spoken || {}).reduce((sum, [model, chars]) => sum + (chars / 1000) * (SARVAM.speakPer1000[model] || 2), 0);
  return { claude, listening, speaking, total: claude + listening + speaking };
}

module.exports = { USD_INR, CHECKED, CLAUDE_PRICES, HAIKU, SARVAM, claudePrice, claudeUsd, callCost };
