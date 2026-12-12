'use strict';

/**
 * The safety screener. It runs first on every final turn, in every phase
 * except while a person from the desk is on the call, before any limit (the
 * turn cap) is applied. The conductor saves the caller's words before calling
 * it, so a fire reported after the cap still reaches the desk.
 *
 *   screen(text, {phase})  → {emergency, emergencyNegated, wantsHuman, complaint, triggerPhrase}
 *   screenPartial(text)    → {suspected, triggerPhrase}
 *
 * On a partial (words still arriving) it may only raise a suspicion: in Hindi,
 * Kannada, Tamil and Telugu the "not" comes after the word, so a transfer
 * waits for the final.
 *
 * "There is no fire, just a noise" is an emergency word said with "no": the
 * screener reports it as negated, and the conductor asks one confirming
 * question instead of transferring.
 */

const rules = require('../rules');

/**
 * Danger, a request for a person and complaints are all heard by
 * server/rules.js: smoke from the bonnet counts as danger, "no fire" is
 * reported as negated, missed visits are complaints, and "talk to a person"
 * asks for one. The screener only decides what each means for the call.
 */
function stepFor(phase) {
  // While we ask for the car, "near the highway" is an address, not an emergency.
  return phase === 'vehicle' ? 'car' : phase === 'problem' ? 'problem' : 'other';
}

/** Screen one final turn. */
function screen(text, { phase = 'problem' } = {}) {
  const raw = String(text || '').trim();
  const r = rules.ruleUnderstand(raw, stepFor(phase));
  const emergency = Boolean(r.emergency);
  return {
    emergency,
    emergencyNegated: emergency && r.emergencyNegated === true,
    wantsHuman: Boolean(r.wantsHuman),
    complaint: Boolean(r.complaint),
    triggerPhrase: raw.slice(0, 200),
    norm: r.norm,
  };
}

/** Screen words still arriving: a suspicion only, never a transfer. */
function screenPartial(text) {
  const s = screen(text, { phase: 'other' });
  return { suspected: s.emergency && !s.emergencyNegated, triggerPhrase: s.triggerPhrase };
}

module.exports = { screen, screenPartial };
