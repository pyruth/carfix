'use strict';

/**
 * The voice engine's view of the app: the commands it may call, with their
 * request and response shapes, checked on every call.
 *
 * Today these are function calls into an in-process implementation (the mock
 * in app-mock.js, later Annamalai's case and visit modules). The shapes are
 * the HTTP ones from contracts/app-commands.md, so the same engine can talk
 * to a separate service later without changing the conductor.
 *
 *   const app = createAppClient(impl);   // impl has every command below
 *   const r = await app.quote({...});    // {ok:true, ...} or {ok:false, error}
 *
 * The wrapper never throws. A request that breaks the contract comes back as
 * `invalid` without reaching the app; an exception, a timeout or a reply that
 * breaks the contract comes back as `unavailable`, so the engine confirms
 * nothing it cannot prove. `postEvents` never blocks and never throws.
 */

const LANGS = ['en', 'hi', 'kn', 'ta', 'te'];
const ERRORS = ['stale_version', 'not_allowed', 'invalid', 'not_found', 'unavailable'];
const HANDOFF_KINDS = ['emergency', 'wants_human', 'complaint', 'not_found', 'off_topic', 'unsure'];
const HANDOFF_STATES = ['connected', 'ended', 'missed', 'callback'];
const VISIT_ACTIONS = ['confirm', 'reschedule', 'cancel'];
const CERTAINTY = ['high', 'medium', 'low'];

/* ---------- a very small shape checker ---------- */

const t = {
  str: { type: 'string', nonEmpty: true },
  text: { type: 'string' },
  int: { type: 'int' },
  bool: { type: 'bool' },
  iso: { type: 'iso' },
  any: { type: 'any' },
  literal: (value) => ({ type: 'literal', value }),
  oneOf: (values) => ({ type: 'enum', values }),
  arr: (items) => ({ type: 'array', items }),
  obj: (fields) => ({ type: 'object', fields }),
  opt: (spec) => ({ ...spec, optional: true }),
};

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** Every way `value` breaks `spec`, as "path: problem" strings. Objects may carry extra fields. */
function check(value, spec, path = 'value', errors = []) {
  if (value === undefined || value === null) {
    if (!spec.optional) errors.push(`${path}: required`);
    return errors;
  }
  switch (spec.type) {
    case 'any':
      break;
    case 'string':
      if (typeof value !== 'string') errors.push(`${path}: not a string`);
      else if (spec.nonEmpty && !value.trim()) errors.push(`${path}: empty`);
      break;
    case 'int':
      if (!Number.isInteger(value)) errors.push(`${path}: not an integer`);
      break;
    case 'bool':
      if (typeof value !== 'boolean') errors.push(`${path}: not a boolean`);
      break;
    case 'iso':
      if (typeof value !== 'string' || !ISO.test(value) || Number.isNaN(Date.parse(value))) errors.push(`${path}: not a UTC ISO time`);
      break;
    case 'literal':
      if (value !== spec.value) errors.push(`${path}: must be ${JSON.stringify(spec.value)}`);
      break;
    case 'enum':
      if (!spec.values.includes(value)) errors.push(`${path}: not one of ${spec.values.join('|')}`);
      break;
    case 'array':
      if (!Array.isArray(value)) errors.push(`${path}: not a list`);
      else value.forEach((item, i) => check(item, spec.items, `${path}[${i}]`, errors));
      break;
    case 'object':
      if (typeof value !== 'object' || Array.isArray(value)) errors.push(`${path}: not an object`);
      else for (const [k, s] of Object.entries(spec.fields)) check(value[k], s, `${path}.${k}`, errors);
      break;
    default:
      errors.push(`${path}: unknown spec`);
  }
  return errors;
}

/* ---------- the shapes ---------- */

const WINDOW = t.obj({ start: t.iso, end: t.iso });
const CONSENT = t.obj({ promptId: t.str, turnSeq: t.int, at: t.iso });
const SYMPTOM = t.obj({
  id: t.str,
  rawPhrase: t.text,
  jobCode: t.opt(t.str),
  position: t.opt(t.str),
  certainty: t.oneOf(CERTAINTY),
  source: t.str,
});
const QUOTE_LINE = t.obj({
  code: t.str,
  kind: t.oneOf(['fixed', 'inspect']),
  partsPaise: t.opt(t.int),
  labourPaise: t.opt(t.int),
  pricePaise: t.opt(t.int),
  lowPaise: t.opt(t.int),
  highPaise: t.opt(t.int),
});
const VISIT_SUMMARY = t.obj({ visitId: t.str, visitVersion: t.int, car: t.any, window: WINDOW });
const OK = t.literal(true);

const REQUESTS = {
  getPolicy: null,
  getCatalog: null,
  putIntake: t.obj({
    opId: t.str,
    callId: t.str,
    turnSeq: t.int,
    expectedCaseVersion: t.opt(t.int),
    lang: t.oneOf(LANGS),
    customerId: t.opt(t.str),
    vehicle: t.obj({ carId: t.opt(t.str), year: t.opt(t.int) }),
    symptoms: t.arr(SYMPTOM),
  }),
  quote: t.obj({ opId: t.str, callId: t.str, caseId: t.str, turnSeq: t.int, expectedCaseVersion: t.int }),
  confirm: t.obj({
    opId: t.str,
    caseId: t.str,
    turnSeq: t.int,
    expectedCaseVersion: t.int,
    quoteVersion: t.int,
    channel: t.oneOf(['whatsapp']),
    consent: CONSENT,
  }),
  createHandoff: t.obj({
    opId: t.str,
    callId: t.str,
    caseId: t.opt(t.str),
    kind: t.oneOf(HANDOFF_KINDS),
    urgent: t.bool,
    triggerPhrase: t.text,
    lang: t.oneOf(LANGS),
    vehicle: t.opt(t.any),
    symptoms: t.arr(t.any),
    corrections: t.arr(t.any),
    lastQuestion: t.opt(t.text),
    quoteId: t.opt(t.str),
  }),
  setHandoffState: t.obj({ ticketId: t.str, state: t.oneOf(HANDOFF_STATES) }),
  upcomingVisits: t.obj({ customerId: t.str }),
  getVisit: t.str,
  visitSlots: t.str,
  visitAction: t.obj({
    opId: t.str,
    visitId: t.str,
    turnSeq: t.int,
    expectedVisitVersion: t.int,
    action: t.oneOf(VISIT_ACTIONS),
    slotId: t.opt(t.str),
    consent: CONSENT,
  }),
};

const RESPONSES = {
  getPolicy: t.obj({
    version: t.str,
    serviceArea: t.obj({ city: t.str }),
    visitFeePaise: t.int,
    payment: t.str,
    cutoffs: t.obj({ freeChangeHours: t.int }),
  }),
  getCatalog: t.obj({
    version: t.str,
    cars: t.arr(t.obj({ id: t.str, name: t.str, years: t.arr(t.int), aliases: t.arr(t.text) })),
    jobs: t.arr(t.obj({ code: t.str, kind: t.oneOf(['fixed', 'inspect']), name: t.any, keywords: t.arr(t.text) })),
  }),
  putIntake: t.obj({ ok: OK, caseId: t.str, caseVersion: t.int }),
  quote: t.obj({
    ok: OK,
    quoteId: t.str,
    quoteVersion: t.int,
    lines: t.arr(QUOTE_LINE),
    visitFeePaise: t.int,
    totalPaise: t.opt(t.int), // the fixed-price lines only; null when no line has a fixed price
    hasInspect: t.bool,
  }),
  confirm: t.obj({ ok: OK, delivery: t.oneOf(['queued']), simulated: t.bool, caseRef: t.str }),
  createHandoff: t.obj({ ok: OK, ticketId: t.str, state: t.oneOf(['queued']) }),
  setHandoffState: t.obj({ ok: OK }),
  upcomingVisits: t.arr(VISIT_SUMMARY),
  getVisit: t.obj({
    visitId: t.str,
    visitVersion: t.int,
    car: t.any,
    window: WINDOW,
    feePaidPaise: t.int,
    freeChangeUntil: t.iso,
    recipient: t.obj({ name: t.str, phone: t.str }),
    allowedActions: t.arr(t.oneOf(VISIT_ACTIONS)),
    consequences: t.obj({
      cancel: t.obj({ retainedPaise: t.int }),
      lateReschedule: t.obj({ forfeitPaise: t.int }),
    }),
  }),
  visitSlots: t.arr(t.obj({ slotId: t.str, window: WINDOW, priceImpactPaise: t.int })),
  visitAction: t.obj({ ok: OK, visitVersion: t.int, window: t.opt(WINDOW) }),
};

const FAILURE = t.obj({ ok: t.literal(false), error: t.oneOf(ERRORS) });
const FAILURE_DETAIL = {
  stale_version: t.obj({ current: t.any }),
  not_allowed: t.obj({ allowedActions: t.arr(t.oneOf(VISIT_ACTIONS)) }),
  invalid: t.obj({ fields: t.arr(t.any) }),
  not_found: t.obj({ what: t.str }),
  unavailable: t.obj({}),
};

const COMMANDS = [...Object.keys(REQUESTS), 'postEvents'];

const isFailure = (res) => Boolean(res && typeof res === 'object' && !Array.isArray(res) && res.ok === false);

/** Problems with a request, [] when it follows the contract. */
function validateRequest(cmd, arg) {
  if (!(cmd in REQUESTS)) return [`unknown command ${cmd}`];
  const spec = REQUESTS[cmd];
  return spec ? check(arg, spec, cmd) : [];
}

/** Problems with a reply (a success or a typed failure), [] when it follows the contract. */
function validateResponse(cmd, res) {
  if (!(cmd in RESPONSES)) return [`unknown command ${cmd}`];
  if (isFailure(res)) {
    const errors = check(res, FAILURE, cmd);
    if (!errors.length) check(res, FAILURE_DETAIL[res.error], cmd, errors);
    return errors;
  }
  return check(res, RESPONSES[cmd], cmd);
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Wrap an implementation of the commands. Options: timeoutMs per command
 * (default 4 s), onViolation({cmd, side, errors}) for contract breaks.
 */
function createAppClient(impl, { timeoutMs = 4000, onViolation = () => {} } = {}) {
  const missing = COMMANDS.filter((c) => typeof impl?.[c] !== 'function');
  if (missing.length) throw new Error(`app implementation is missing: ${missing.join(', ')}`);

  const client = { impl };
  for (const cmd of Object.keys(REQUESTS)) {
    client[cmd] = async (arg) => {
      const reqErrors = validateRequest(cmd, arg);
      if (reqErrors.length) {
        onViolation({ cmd, side: 'request', errors: reqErrors });
        return { ok: false, error: 'invalid', fields: reqErrors };
      }
      let res;
      try {
        res = await withTimeout(Promise.resolve().then(() => impl[cmd](arg)), timeoutMs);
      } catch (err) {
        return { ok: false, error: 'unavailable', reason: err && err.message === 'timeout' ? 'timeout' : 'exception' };
      }
      const resErrors = validateResponse(cmd, res);
      if (resErrors.length) {
        onViolation({ cmd, side: 'response', errors: resErrors });
        return { ok: false, error: 'unavailable', reason: 'contract' };
      }
      return res;
    };
  }
  client.postEvents = (callId, events) => {
    try {
      const r = impl.postEvents(callId, events);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch {
      /* events never stop a call */
    }
  };
  return client;
}

module.exports = {
  createAppClient,
  validateRequest,
  validateResponse,
  isFailure,
  check,
  COMMANDS,
  REQUESTS,
  RESPONSES,
  LANGS,
  ERRORS,
  HANDOFF_KINDS,
  HANDOFF_STATES,
  VISIT_ACTIONS,
  CERTAINTY,
};
