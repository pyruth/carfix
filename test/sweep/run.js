'use strict';

/**
 * Plays one off-script scenario through the call engine and checks it.
 * Used by test/offscript.test.js (built-in rules, free, every `npm test`) and
 * scripts/sweep.js (Claude switched on, costs a little, run by hand).
 */

const SCRIPTS = { hi: /[ऀ-ॿ]/, kn: /[ಀ-೿]/, ta: /[஀-௿]/, te: /[ఀ-౿]/ };
const INDIC = /[ऀ-෿]/;
const LEAK = /\{[a-z]+\}|\bundefined\b|\bnull\b|\bNaN\b|\[object/;

/** Problems with one reply, whatever the scenario. */
function checkReply(r, ended) {
  const bad = [];
  if (!r) return ['no reply at all (call lost)'];
  const say = typeof r.say === 'string' ? r.say : null;
  if (say === null) return ['reply has no text'];
  if (!ended && !say.trim()) bad.push('empty reply on a live call');
  if (LEAK.test(say)) bad.push(`template leak: "${say.match(LEAK)[0]}"`);
  if (say.length > 600) bad.push(`reply too long to speak (${say.length} chars)`);
  const own = SCRIPTS[r.lang];
  if (say.trim()) {
    if (own && !own.test(say)) bad.push(`reply is not in ${r.lang} script`);
    if (!own && INDIC.test(say)) bad.push('English reply contains Indian-script text');
    for (const [id, re] of Object.entries(SCRIPTS)) if (id !== r.lang && re.test(say) && !(id === 'hi' && r.lang === 'hi')) bad.push(`${r.lang} reply contains ${id} script`);
  }
  return bad;
}

function checkExpect(expect, last, prev) {
  const a = last.agent || {};
  const bad = [];
  // A vague problem may fairly get a question back (Claude asks up to two) instead of a guess.
  if (expect.orAsks && a.status === 'in_progress' && a.step === 'problem' && /\?\s*$/.test(last.say || '')) return bad;
  const codes = (a.job && a.job.codes) || [];
  const is = (what, got, want) => got !== want && bad.push(`${what}: expected ${want}, got ${got}`);
  if (expect.status) is('status', a.status, expect.status);
  if (expect.step) is('step', a.step, expect.step);
  if (expect.handoff) is('handoff', a.handoffReason, expect.handoff);
  if (expect.notHandoff && a.status === 'handoff') bad.push(`handed to a person (${a.handoffReason}) but should not be`);
  if (expect.notBooked && a.status === 'booked') bad.push('booked but should not be');
  for (const code of expect.jobs || []) if (!codes.includes(code)) bad.push(`job ${code} missing (have ${codes.join(', ') || 'none'})`);
  if (expect.onlyJobs && codes.join() !== expect.onlyJobs.join()) bad.push(`jobs: expected ${expect.onlyJobs.join(', ')}, got ${codes.join(', ') || 'none'}`);
  if (expect.car && !(a.car && a.car.name.includes(expect.car))) bad.push(`car: expected ${expect.car}, got ${a.car ? a.car.name : 'none'}`);
  if (expect.area && !(a.area && a.area.name.includes(expect.area))) bad.push(`area: expected ${expect.area}, got ${a.area ? a.area.name : 'none'}`);
  if (expect.city && !(a.area && a.area.city === expect.city)) bad.push(`city: expected ${expect.city}, got ${a.area ? a.area.city : 'none'}`);
  if (expect.lang) is('language', last.lang, expect.lang);
  if (expect.say && !expect.say.test(last.say)) bad.push(`reply should match ${expect.say}`);
  if (expect.notSay && expect.notSay.test(last.say)) bad.push(`reply should not match ${expect.notSay}`);
  if (expect.repeats && !(prev && last.say && prev.say.includes(last.say))) bad.push('reply did not repeat the question');
  return bad;
}

/**
 * Returns { id, turns: [{ said, reply, ms }], problems: [...], checked, tokens }.
 * `checkExpectations` false skips the scenario's own expectations (invariants still apply).
 */
async function runScenario(call, sc, { checkExpectations = true } = {}) {
  const problems = [];
  const turns = [];
  const start = call.startCall({ lang: sc.lang });
  problems.push(...checkReply(start, false).map((p) => `greeting: ${p}`));
  let prev = start;
  let last = start;
  for (const [i, said] of sc.lines.entries()) {
    const ended = last.agent && last.agent.status !== 'in_progress';
    const began = Date.now();
    let r;
    try {
      r = await call.handleTurn(start.callId, said);
    } catch (err) {
      problems.push(`turn ${i + 1} crashed: ${err.stack.split('\n').slice(0, 2).join(' ')}`);
      break;
    }
    turns.push({ said, reply: r && r.say, lang: r && r.lang, step: r && r.agent && (r.agent.status === 'in_progress' ? r.agent.step : r.agent.status), ms: Date.now() - began });
    problems.push(...checkReply(r, ended).map((p) => `turn ${i + 1} ("${said.slice(0, 40)}"): ${p}`));
    if (!r) break;
    prev = last;
    last = r;
  }
  if (checkExpectations && turns.length === sc.lines.length) problems.push(...checkExpect(sc.expect || {}, last, prev));
  const c = call.getCall(start.callId);
  // The caller hangs up: a time still held for this call is let go, as on a real call.
  call.hangUp(start.callId);
  return { id: sc.id, turns, problems, checked: checkExpectations, tokens: (c && c.claudeTokens) || {}, claudeMs: (c && c.claudeMs) || [] };
}

module.exports = { runScenario, checkReply };
