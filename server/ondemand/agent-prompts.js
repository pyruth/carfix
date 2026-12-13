'use strict';

/**
 * Claude for what the on-demand agent's rules miss (contracts/ondemand.md section 3).
 *
 *   const reader = createReader({ apiKey, model?, timeoutMs?, client? })   null without a key
 *   await reader.read({ text, lang, stage, question, options }, { signal, onUsage })
 *       -> { intent, option, kind, en } | null
 *   await reader.translate([text, ...]) -> [english, ...] | null       (the call summary's English lines)
 *   await reader.carSize(text, { signal }) -> { name, segment } | null  (a car the rules don't know: its size)
 *
 * Claude only classifies. It never speaks to the caller and never produces a
 * price, a brand or a warranty: `option` is a number from the list it was given,
 * and the agent speaks that option from the quote's paise. A late or failed reply
 * is dropped (the caller of read() races it against its own time limit).
 *
 * Same request shape as server/voice/extractor.js: Claude Haiku 5.5 by default
 * (CARFIX_OD_MODEL or CARFIX_V2_MODEL), thinking off, structured output, no SDK
 * retries. Haiku is the house choice for this per-turn, latency-bound lane.
 *
 * onUsage(usage, model), optional on read / translate / carSize: called with each
 * Anthropic response's `usage`, so the call summary can count tokens and cost.
 * PROMPT_VERSION: 8 characters of sha1 over the prompts, schemas and model, so the
 * desk can compare calls before and after a prompt change.
 */

const Anthropic = require('@anthropic-ai/sdk');

const DEFAULT_MODEL = 'claude-haiku-5-5';
const DEFAULT_TIMEOUT_MS = 2500;

const INTENTS = [
  'pick', 'yes', 'no', 'repeat', 'show_screen', 'availability',
  'how_long', 'cancel', 'refund', 'person', 'call_mechanic', 'keep_trying', 'wait', 'bye',
  'service_wash', 'service_breakdown', 'service_battery', 'other_service',
  'breakdown_kind', 'unsafe', 'too_expensive', 'unclear',
];
const KINDS = ['jump', 'flat', 'lock', 'fuel', 'tow', 'not_sure'];

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['intent', 'option', 'kind', 'en'],
  properties: {
    intent: { type: 'string', enum: INTENTS },
    option: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    kind: { anyOf: [{ type: 'string', enum: KINDS }, { type: 'null' }] },
    en: { type: 'string' },
  },
};

const SYSTEM_PROMPT = `You read one thing a caller said on a phone call with CarFix, a doorstep car service in Bengaluru (car wash, breakdown help, battery replacement). Callers speak English, Hindi, Kannada, Tamil or Telugu, often mixed, often with English words and numbers inside another language. The text comes from speech recognition and can be misspelt.

Return JSON with:
- intent: what the caller wants, for the stage and the question given.
  pick: they chose one of the numbered options (put its number in "option").
  yes / no: an answer to a yes-or-no question.
  repeat: they want the options or the question said again.
  show_screen: they want the options on their phone screen.
  availability: before anything is booked or paid, they ask whether someone is free or available now, or how soon someone can come. Choose this even when the question comes with other words ("will you clean it, but is someone free now?").
  how_long: after booking, where the mechanic is or how long until they arrive.
  cancel, refund (when will I get my money back), person (a human), call_mechanic (talk to the mechanic directly), keep_trying (keep looking for a mechanic), wait (they will wait for the late mechanic), bye (nothing more).
  service_wash / service_breakdown / service_battery: the service they need. other_service: a service CarFix does not offer here (AC, repairs, insurance, servicing).
  breakdown_kind: what happened to the car (put it in "kind").
  unsafe: they are not safe, in traffic, on a highway or flyover, or there is fire, smoke, an accident or an injury.
  too_expensive: a price complaint or a discount request.
  unclear: anything else, or when you are not sure.
- option: the number of the chosen option (1, 2 or 3) when intent is pick; otherwise null. "The middle one" of three is 2; "the cheapest" is the lowest price; "the best" or "the longest warranty" is the highest. Never a number that is not in the list.
- kind: for breakdown_kind: jump (won't start, dead battery), flat (flat or punctured tyre), lock (locked out, keys inside), fuel (out of fuel), tow (needs towing), not_sure. Otherwise null.
- en: the caller's words translated into plain English, short.

Choose unclear rather than guess.`;

const CAR_PROMPT = `A caller in India named their car on a phone call. The text comes from speech recognition, in English, Hindi, Kannada, Tamil or Telugu, and can be misspelt.
Return the car's make and model in English (for example "Skoda Slavia"), and its size:
- hatchback: small cars (Swift, i20, Tiago, Kwid, Polo)
- sedan: cars with a boot (City, Dzire, Verna, Ciaz, Slavia, Virtus)
- suv: SUVs, MUVs and vans (Creta, Nexon, Innova, Ertiga, XUV700, Hector, Carens)
If the text does not name a car you recognise, segment is null. Never guess from a brand alone when the brand makes cars of different sizes.`;

const TRANSLATE_PROMPT = 'Translate each line a caller said on a phone call into short, plain English. Keep brand and package names as they are. Return one English line per input line, in the same order.';

const modelFromEnv = () => process.env.CARFIX_OD_MODEL || process.env.CARFIX_V2_MODEL || DEFAULT_MODEL;
const PROMPT_VERSION = require('node:crypto')
  .createHash('sha1')
  .update([SYSTEM_PROMPT, JSON.stringify(SCHEMA), CAR_PROMPT, TRANSLATE_PROMPT, modelFromEnv()].join('\n---\n'))
  .digest('hex')
  .slice(0, 8);

function turnMessage({ text, lang, stage, question, options }) {
  const lines = [`Stage: ${stage || 'other'}`, `Caller's language: ${lang || 'unknown'}`];
  if (question) lines.push(`The agent just asked: ${question}`);
  if (Array.isArray(options) && options.length) {
    lines.push('Options read out:');
    options.forEach((o, i) => lines.push(`${i + 1}. ${o.name}${o.brand ? ` (brand ${o.brand}, ${o.warrantyYears}-year warranty)` : ''}, ₹${Math.round((o.totalPaise ?? o.payNowPaise ?? 0) / 100)}`));
  }
  lines.push(`The caller said: """${String(text || '').slice(0, 600)}"""`);
  return lines.join('\n');
}

function sanitize(out, optionCount) {
  if (!out || typeof out !== 'object') return null;
  const intent = INTENTS.includes(out.intent) ? out.intent : 'unclear';
  let option = Number.isInteger(out.option) && out.option >= 1 && out.option <= optionCount ? out.option : null;
  if (intent === 'pick' && option === null) return { intent: 'unclear', option: null, kind: null, en: typeof out.en === 'string' ? out.en.slice(0, 300) : '' };
  if (intent !== 'pick') option = null;
  const kind = intent === 'breakdown_kind' && KINDS.includes(out.kind) ? out.kind : null;
  return { intent, option, kind, en: typeof out.en === 'string' ? out.en.slice(0, 300) : '' };
}

function createReader({ apiKey = '', model, timeoutMs, client = null, log = (m) => console.warn(m) } = {}) {
  if (!client && !apiKey) return null;
  const useModel = model || modelFromEnv();
  const deadline = Number(timeoutMs) > 0 ? Number(timeoutMs) : Number(process.env.CARFIX_OD_MODEL_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const api = client || new Anthropic({ apiKey, maxRetries: 0, timeout: deadline });

  async function ask(system, content, schema, { signal, maxTokens = 400, timeout = deadline, onUsage = null } = {}) {
    const response = await api.messages.create(
      {
        model: useModel,
        max_tokens: maxTokens,
        thinking: { type: 'disabled' },
        output_config: { effort: 'low', format: { type: 'json_schema', schema } },
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content }],
      },
      { signal, timeout },
    );
    if (typeof onUsage === 'function' && response && response.usage) {
      try {
        onUsage(response.usage, response.model || useModel);
      } catch {
        /* counting never breaks a turn */
      }
    }
    if (!response || response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') return null;
    const block = (response.content || []).find((b) => b.type === 'text');
    return block ? JSON.parse(block.text) : null;
  }

  async function read(turn, { signal, onUsage } = {}) {
    try {
      return sanitize(await ask(SYSTEM_PROMPT, turnMessage(turn), SCHEMA, { signal, onUsage }), (turn.options || []).length);
    } catch (err) {
      if (!(signal && signal.aborted)) log(`[ondemand-agent] Claude: ${err && err.name}: ${err && err.message}; rules only for this turn`);
      return null;
    }
  }

  const TRANSLATE_SCHEMA = { type: 'object', additionalProperties: false, required: ['en'], properties: { en: { type: 'array', items: { type: 'string' } } } };
  async function translate(texts, { onUsage } = {}) {
    try {
      const out = await ask(TRANSLATE_PROMPT, JSON.stringify(texts), TRANSLATE_SCHEMA, { maxTokens: 1200, timeout: 4000, onUsage });
      return out && Array.isArray(out.en) ? out.en : null;
    } catch {
      return null;
    }
  }

  // Callers don't know if their car is a sedan or an SUV, so they name it and Claude
  // works out the size (the wash price and battery size depend on it).
  const CAR_TIMEOUT_MS = Math.max(deadline, 4000); // asked once per call, so a little longer than a turn
  const CAR_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'segment'],
    properties: { name: { type: 'string' }, segment: { anyOf: [{ type: 'string', enum: ['hatchback', 'sedan', 'suv'] }, { type: 'null' }] } },
  };
  async function carSize(text, { signal, onUsage } = {}) {
    try {
      const said = String(text || '').slice(0, 200);
      const out = await ask(CAR_PROMPT, 'The caller said: ' + JSON.stringify(said), CAR_SCHEMA, { signal, maxTokens: 120, timeout: CAR_TIMEOUT_MS, onUsage });
      if (!out || !['hatchback', 'sedan', 'suv'].includes(out.segment)) return null;
      return { name: String(out.name || '').trim().slice(0, 60) || null, segment: out.segment };
    } catch (err) {
      if (!(signal && signal.aborted)) log(`[ondemand-agent] Claude car size: ${err && err.name}: ${err && err.message}`);
      return null;
    }
  }

  return { read, translate, carSize, model: useModel, timeoutMs: deadline };
}

let shared;
/** One reader per process, from ANTHROPIC_API_KEY (null when there is none: rules only). */
function defaultReader() {
  if (shared === undefined) shared = createReader({ apiKey: require('../config').anthropicKey });
  return shared;
}

module.exports = { createReader, defaultReader, sanitize, turnMessage, SYSTEM_PROMPT, SCHEMA, INTENTS, KINDS, DEFAULT_MODEL, PROMPT_VERSION };
