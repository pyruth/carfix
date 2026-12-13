'use strict';

/**
 * The on-demand job (contracts/ondemand.md sections 2, 3, 9 and 11): stored in
 * od_jobs, versioned, deduped by opId, and broadcast as job.updated after every
 * change. W1 owns this file.
 *
 *   create, get, list, update            the record and its facts (never the state)
 *   quote, choose, showOptions           options from quote.js, the pick by voice or screen
 *   move                                 one state change from the table in section 2
 *   flag, handover, cancel, addCall      flags, cancel by voice (section 3, "After booking")
 *   ring, endRing, answerRing, declineRing   CarFix calling the customer (section 9)
 *   reset, setClock                      tests
 *
 * Every command returns { ok: true, job, ...extra } or { ok: false, error, ...extra }
 * (section 6, "Results"). A repeated opId returns the first successful result;
 * failures are not stored, so an opId may be retried (contracts/app-commands.md).
 *
 * Payment and refund live in payment.js; dispatch (W2) starts by itself when it
 * sees job.updated in state "paid".
 */

const crypto = require('node:crypto');
const store = require('./store');
const events = require('./events');
const quotes = require('./quote');
const services = require('../data/services.json');
const { catalogue } = require('../pricing');

const CARS = new Map([...catalogue.cars, ...catalogue.moreCars].map((c) => [c.id, c]));

const SERVICES = ['wash', 'breakdown', 'battery'];
const STATES = ['draft', 'quoted', 'paid', 'dispatching', 'assigned', 'en_route', 'arrived', 'started', 'completed', 'no_partner', 'partner_cancelled', 'cancelled', 'refunded'];
const BY = ['customer', 'agent', 'partner', 'desk', 'system'];
const SEGMENTS = ['hatchback', 'sedan', 'suv'];
const FUELS = ['petrol', 'diesel', 'cng', 'electric'];
const FLAG_REASONS = ['safety', 'handover', 'no_partner', 'partner_cancelled', 'late', 'payment_failed', 'cancelled_after_assign', 'out_of_area', 'otp_locked'];
const CANCEL_REASONS = ['changed_mind', 'no_partner', 'late', 'partner_cancelled', 'other'];
const CANCEL_BY = ['customer', 'partner', 'desk', 'system'];
const CANCEL_VIA = ['voice', 'desk', 'system'];
const PICK_REASONS = ['not_understood', 'silence', 'weak_connection', 'call_dropped', 'no_mic', 'asked'];
const RING_REASONS = ['assigned', 'late', 'no_partner', 'partner_cancelled'];
const KEEP_TRYING_MAX = 2;

/** Every allowed move (section 2). Conditions on some of them are in why(). */
const MOVES = {
  draft: ['quoted', 'cancelled'],
  quoted: ['quoted', 'paid', 'cancelled'],
  paid: ['dispatching', 'cancelled'],
  dispatching: ['assigned', 'no_partner', 'cancelled'],
  no_partner: ['dispatching', 'cancelled'],
  assigned: ['en_route', 'partner_cancelled', 'cancelled'],
  en_route: ['arrived', 'partner_cancelled', 'cancelled'],
  arrived: ['started'],
  started: ['completed'],
  completed: [],
  partner_cancelled: ['dispatching', 'cancelled'],
  cancelled: ['refunded'],
  refunded: [],
};

let clock = () => new Date();
const iso = () => clock().toISOString();
/** Tests: a fixed clock (night hours, timestamps). setClock() goes back to the real one. */
function setClock(fn) {
  clock = fn || (() => new Date());
}

const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const isObj = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
const fail = (error, extra = {}) => ({ ok: false, error, ...extra });
const str = (x, max = 200) => (typeof x === 'string' ? x.trim().slice(0, max) : undefined);

/* ---------- storage ---------- */

function save(job) {
  store
    .db()
    .prepare(
      `INSERT INTO od_jobs (id, state, service, partner_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET state = excluded.state, service = excluded.service, partner_id = excluded.partner_id,
         data = excluded.data, updated_at = excluded.updated_at`,
    )
    .run(job.id, job.state, job.service || '', job.partner ? job.partner.id : null, JSON.stringify(job), Date.parse(job.createdAt), Date.parse(job.updatedAt));
}

/** One job, or null. */
function get(id) {
  if (id == null) return null;
  return store.parse(store.db().prepare('SELECT data FROM od_jobs WHERE id = ?').get(String(id)));
}

/** Jobs, newest first: { state?, limit? }. */
function list({ state = null, limit = 500 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 500, 1), 5000);
  const rows = state
    ? store.db().prepare('SELECT data FROM od_jobs WHERE state = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(String(state), n)
    : store.db().prepare('SELECT data FROM od_jobs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(n);
  return rows.map(store.parse);
}

/** Tests: an empty od_jobs, no remembered opIds, the real clock. */
function reset() {
  store.db().exec('DELETE FROM od_jobs');
  done.clear();
  outbox.length = 0;
  setClock(null);
}

/* ---------- opId dedupe and the one way a job changes ---------- */

const done = new Map(); // opId -> the first successful result
const DONE_MAX = 5000;

function remember(opId, result) {
  if (!opId) return;
  done.set(String(opId), clone(result));
  if (done.size > DONE_MAX) done.delete(done.keys().next().value);
}
const replayed = (opId) => (opId && done.has(String(opId)) ? clone(done.get(String(opId))) : null);

/** fn may return this (or same(extra)) when it changed nothing: no new version, no event. */
const NO_CHANGE = Symbol('no change');
const same = (extra = {}) => ({ [NO_CHANGE]: true, ...extra });
const extras = (out) => (isObj(out) ? Object.fromEntries(Object.entries(out)) : {});

/**
 * events.publish tells in-process listeners before it writes to the streams, so
 * a listener that changes the job at once (dispatch starting on "paid") would
 * reach the screens before the change that woke it. Changes made inside a
 * publish wait here and go out right after it, in order.
 */
const outbox = [];
let publishing = false;
function emit(e) {
  outbox.push(e);
  if (publishing) return;
  publishing = true;
  try {
    while (outbox.length) events.publish(outbox.shift());
  } finally {
    publishing = false;
  }
}

function publish(job) {
  emit({ type: 'job.updated', jobId: job.id, partnerIds: job.partner ? [job.partner.id] : [], data: { job } });
}

/**
 * Load the job, check expectedVersion, let fn change it in place, then save,
 * remember the opId and publish. fn returns a failure ({ ok: false }), NO_CHANGE
 * or same(extra), or extra fields for the result (or nothing).
 */
function change(opId, jobId, fn, { expectedVersion } = {}) {
  const again = replayed(opId);
  if (again) return again;
  const job = get(jobId);
  if (!job) return fail('not_found', { what: 'job' });
  if (expectedVersion != null && expectedVersion !== '' && Number(expectedVersion) !== job.version) {
    return fail('stale_version', { current: { version: job.version } });
  }
  const openBefore = new Set(job.flags.filter((f) => !f.resolvedAt));
  const flagsBefore = job.flags.length;
  const out = fn(job);
  if (out && out.ok === false) return out;
  if (out === NO_CHANGE || (out && out[NO_CHANGE])) {
    const result = { ok: true, job, ...extras(out) };
    remember(opId, result);
    return result;
  }
  job.version += 1;
  job.updatedAt = iso();
  save(job);
  const result = { ok: true, job: clone(job), ...extras(out) };
  remember(opId, result);
  const partnerIds = job.partner ? [job.partner.id] : [];
  publish(job);
  for (const f of job.flags.slice(flagsBefore)) emit({ type: 'job.flagged', jobId: job.id, partnerIds, data: { reason: f.reason, flag: f } });
  for (const f of openBefore) if (f.resolvedAt) emit({ type: 'job.resolved', jobId: job.id, partnerIds, data: { reason: f.reason, flag: f } });
  return result;
}

/* ---------- moves ---------- */

/** How many times "keep trying" took the job from no_partner back to dispatching. */
function keepTries(job) {
  let n = 0;
  for (let i = 1; i < job.timeline.length; i++) if (job.timeline[i].state === 'dispatching' && job.timeline[i - 1].state === 'no_partner') n += 1;
  return n;
}

/** null when the move is allowed, else why not. */
function why(job, to) {
  if (!(MOVES[job.state] || []).includes(to)) return 'not_from_here';
  if (job.state === 'quoted' && to === 'paid' && !job.chosenOptionId) return 'no_option';
  if (job.state === 'cancelled' && to === 'refunded' && job.payment.status !== 'paid') return 'nothing_paid';
  if (job.state === 'no_partner' && to === 'dispatching' && keepTries(job) >= KEEP_TRYING_MAX) return 'keep_trying_limit';
  return null;
}
const allowedMoves = (job) => (MOVES[job.state] || []).filter((to) => !why(job, to));
const refuse = (job, to, reason) => fail('not_allowed', { reason, from: job.state, to, allowedActions: allowedMoves(job) });

function addFlag(job, reason, extra = {}) {
  if (job.flags.some((f) => f.reason === reason && !f.resolvedAt)) return false;
  job.flags.push({ reason, at: iso(), ...extra });
  return true;
}
function resolveFlags(job, reasons) {
  for (const f of job.flags) if (reasons.includes(f.reason) && !f.resolvedAt) f.resolvedAt = iso();
}

/** Enter a state: the timeline, and what the contract says happens with it. */
function enter(job, to, by, { prevPartnerId = null } = {}) {
  const from = job.state;
  job.state = to;
  job.timeline.push({ state: to, at: iso(), by });
  if (to === 'dispatching') {
    // The partner card is cleared when the next dispatch starts; one who cancelled is not asked again.
    if (from === 'partner_cancelled' && prevPartnerId && !job.dispatch.excludedPartnerIds.includes(prevPartnerId)) job.dispatch.excludedPartnerIds.push(prevPartnerId);
    job.partner = null;
  }
  if (to === 'no_partner') addFlag(job, 'no_partner');
  if (to === 'partner_cancelled') addFlag(job, 'partner_cancelled');
  if (to === 'assigned') resolveFlags(job, ['no_partner', 'partner_cancelled']);
  if (to === 'cancelled') resolveFlags(job, ['no_partner', 'partner_cancelled', 'late']);
}

const LOCKED = new Set(['id', 'ref', 'version', 'state', 'timeline', 'createdAt', 'updatedAt']);
/** Merge a patch: objects one level deep (dispatch, partner, payment...), anything else replaced. */
function merge(job, patch) {
  if (!isObj(patch)) return;
  for (const [k, v] of Object.entries(patch)) {
    if (LOCKED.has(k) || v === undefined) continue;
    job[k] = isObj(job[k]) && isObj(v) ? { ...job[k], ...clone(v) } : clone(v);
  }
}

/** The amount on the payment sheet follows the chosen option until it's paid. */
function syncAmount(job) {
  if (job.payment.status === 'paid' || job.payment.status === 'refunded') return;
  const option = job.options.find((o) => o.id === job.chosenOptionId);
  job.payment.amountPaise = option ? option.payNowPaise : 0;
}

/**
 * move({opId, jobId, to, by, patch?, expectedVersion?}): one state change from
 * section 2, with patch merged in the same version. W2 uses it for dispatching,
 * assigned, en_route, arrived, started, completed, no_partner, partner_cancelled.
 */
function move({ opId, jobId, to, by = 'system', patch, expectedVersion } = {}) {
  return change(
    opId,
    jobId,
    (job) => {
      if (!STATES.includes(to)) return fail('invalid', { fields: ['to'] });
      if (!BY.includes(by)) return fail('invalid', { fields: ['by'] });
      const no = why(job, to);
      if (no) return refuse(job, to, no);
      const prevPartnerId = (job.partner && job.partner.id) || job.dispatch.assignedPartnerId || null;
      merge(job, patch);
      enter(job, to, by, { prevPartnerId });
      return undefined;
    },
    { expectedVersion },
  );
}

/* ---------- the record and its facts ---------- */

function qrLookup(code) {
  const key = String(code || '').trim().toUpperCase();
  const q = services.qr[key];
  const c = q && CARS.get(q.carId);
  if (!c) return fail('not_found', { what: 'qr' });
  return { ok: true, code: key, car: { carId: c.id, name: c.name, segment: c.segment, fuel: q.fuel, year: q.year }, customer: q.customer };
}

/** A car: { carId?, name?, segment?, fuel?, year? }. A known carId fills name and segment. */
function cleanCar(c, fields) {
  if (!isObj(c)) return fields.push('car'), null;
  const car = {};
  if (c.carId != null) {
    const known = CARS.get(String(c.carId));
    if (!known) fields.push('car.carId');
    else Object.assign(car, { carId: known.id, name: known.name, segment: known.segment });
  }
  if (!car.name && c.name != null) car.name = str(c.name, 80);
  if (!car.segment && c.segment != null) {
    if (SEGMENTS.includes(c.segment)) car.segment = c.segment;
    else fields.push('car.segment');
  }
  if (c.fuel != null) {
    if (FUELS.includes(c.fuel)) car.fuel = c.fuel;
    else fields.push('car.fuel');
  }
  if (c.year != null) {
    const y = Number(c.year);
    if (Number.isInteger(y) && y >= 1980 && y <= 2035) car.year = y;
    else fields.push('car.year');
  }
  return car;
}

function cleanLocation(l, fields) {
  // A typed address with no pin (location blocked on the phone): the call and the
  // quote work; dispatch needs a pin, so it finds nobody until one is shared.
  if (isObj(l) && l.lat === undefined && l.lng === undefined && str(l.address)) {
    const typed = { address: str(l.address), via: ['web', 'voice', 'desk'].includes(l.via) ? l.via : 'web' };
    if (str(l.landmark)) typed.landmark = str(l.landmark);
    return typed;
  }
  if (!isObj(l) || !Number.isFinite(l.lat) || !Number.isFinite(l.lng) || Math.abs(l.lat) > 90 || Math.abs(l.lng) > 180) return fields.push('location'), null;
  const loc = { lat: l.lat, lng: l.lng, via: ['web', 'voice', 'desk'].includes(l.via) ? l.via : 'web' };
  if (Number.isFinite(l.accuracyM) && l.accuracyM >= 0) loc.accuracyM = Math.round(l.accuracyM);
  if (str(l.address)) loc.address = str(l.address);
  if (str(l.landmark)) loc.landmark = str(l.landmark);
  return loc;
}

function cleanCustomer(c, fields) {
  if (!isObj(c)) return fields.push('customer'), null;
  const out = {};
  for (const k of ['id', 'phone', 'name']) if (str(c[k], 80)) out[k] = str(c[k], 80);
  return out;
}

function newId() {
  return `job-${crypto.randomBytes(5).toString('hex')}`;
}

/** create({opId, service?, car?, location?, qr?, customer?, callId?, by?}): a draft job. qr fills the car and customer. */
function create({ opId, service, car, location, qr, customer, callId, by = 'customer' } = {}) {
  const again = replayed(opId);
  if (again) return again;
  const fields = [];
  if (service != null && service !== '' && !SERVICES.includes(service)) fields.push('service');
  if (!BY.includes(by)) fields.push('by');
  let fromQr = null;
  if (qr != null && qr !== '') {
    fromQr = qrLookup(qr);
    if (!fromQr.ok) return fromQr;
  }
  const carIn = car != null ? (isObj(car) && car.carId === undefined && fromQr ? { ...fromQr.car, ...car } : car) : fromQr ? fromQr.car : null;
  const cleanCarV = carIn ? cleanCar(carIn, fields) : {};
  const loc = location != null ? cleanLocation(location, fields) : null;
  const custIn = customer != null ? customer : fromQr && fromQr.customer ? fromQr.customer : null;
  const cust = custIn ? cleanCustomer(custIn, fields) : {};
  if (fields.length) return fail('invalid', { fields });

  const at = iso();
  const count = store.db().prepare('SELECT COUNT(*) AS n FROM od_jobs').get().n;
  const call = str(callId, 80) || null;
  const job = {
    id: newId(),
    ref: `CF-${2001 + Number(count)}`,
    version: 1,
    service: service || null,
    state: 'draft',
    customer: cust,
    car: cleanCarV,
    location: loc,
    safety: { asked: false, safe: null },
    details: {},
    options: [],
    chosenOptionId: null,
    pick: { onScreen: false, reason: null, shownAt: null, heardTries: 0, via: null },
    payment: { mode: service ? services.services[service].pay : null, amountPaise: 0, status: 'none', ref: null },
    dispatch: { rule: 'nearest', round: 0, wave: 0, startedAt: null, waves: [], offers: [], assignedPartnerId: null, excludedPartnerIds: [], scoreBreakdown: null },
    partner: null,
    rings: [],
    cancel: null,
    otp: { start: null },
    extras: [],
    flags: [],
    timeline: [{ state: 'draft', at, by }],
    callId: call,
    callIds: call ? [call] : [],
    qr: fromQr ? fromQr.code : null,
    createdAt: at,
    updatedAt: at,
  };
  save(job);
  const result = { ok: true, job: clone(job) };
  remember(opId, result);
  publish(job);
  return result;
}

const FACTS = ['service', 'customer', 'location', 'car', 'safety', 'details', 'pick', 'partner', 'dispatch'];
const EARLY = ['service', 'location', 'car']; // only before paying; after, a wrong location goes to a person (section 3)

/**
 * update({opId, jobId, expectedVersion?, service?, customer?, location?, car?, safety?, details?, pick?, partner?, dispatch?}):
 * facts only, never the state. Objects merge one level deep. A car with a carId
 * (or a location with lat/lng) replaces the old one; without, it fills in.
 */
function update({ opId, jobId, expectedVersion, ...facts } = {}) {
  return change(
    opId,
    jobId,
    (job) => {
      const fields = [];
      const all = Object.keys(facts).filter((k) => facts[k] !== undefined);
      // The state and the record's own fields never change here; other unknown keys are ignored (and listed).
      const locked = all.filter((k) => LOCKED.has(k) || ['options', 'chosenOptionId', 'payment', 'rings', 'flags', 'cancel'].includes(k));
      if (locked.length) return fail('invalid', { fields: locked });
      const given = all.filter((k) => FACTS.includes(k));
      const ignored = all.filter((k) => !FACTS.includes(k));
      if (!given.length) return same(ignored.length ? { ignored } : {});
      const early = given.filter((k) => EARLY.includes(k));
      if (early.length && !['draft', 'quoted'].includes(job.state)) return fail('not_allowed', { reason: 'already_paid', fields: early, allowedActions: ['handover'] });

      if (facts.service !== undefined && facts.service !== job.service) {
        if (!SERVICES.includes(facts.service)) fields.push('service');
        else {
          // Another service: the old options and details no longer apply; quote again.
          job.service = facts.service;
          job.payment.mode = services.services[facts.service].pay;
          job.details = {};
          job.options = [];
          job.chosenOptionId = null;
          job.pick.via = null;
          syncAmount(job);
        }
      }
      if (facts.customer !== undefined) job.customer = { ...job.customer, ...(cleanCustomer(facts.customer, fields) || {}) };
      if (facts.location !== undefined) {
        const l = facts.location;
        const whole = isObj(l) && (l.lat !== undefined || l.lng !== undefined) ? l : { ...(job.location || {}), ...(isObj(l) ? l : {}) };
        const loc = cleanLocation(whole, fields);
        if (loc) job.location = loc;
      }
      if (facts.car !== undefined) {
        const c = facts.car;
        const whole = isObj(c) && 'carId' in c ? c : { ...(job.car || {}), ...(isObj(c) ? c : {}) };
        const car = cleanCar(whole, fields);
        if (car) job.car = car;
      }
      if (facts.safety !== undefined) {
        const s = facts.safety;
        if (!isObj(s) || (s.asked !== undefined && typeof s.asked !== 'boolean') || (s.safe !== undefined && s.safe !== null && typeof s.safe !== 'boolean')) fields.push('safety');
        else {
          job.safety = { ...job.safety, ...(s.asked !== undefined ? { asked: s.asked } : {}), ...(s.safe !== undefined ? { safe: s.safe } : {}), ...(str(s.notes, 500) ? { notes: str(s.notes, 500) } : {}) };
          if (job.safety.safe === false) addFlag(job, 'safety');
        }
      }
      if (facts.details !== undefined) {
        if (!isObj(facts.details) || JSON.stringify(facts.details).length > 4000) fields.push('details');
        else job.details = { ...job.details, ...clone(facts.details) };
      }
      if (facts.pick !== undefined) {
        const p = facts.pick;
        const bad =
          !isObj(p) ||
          (p.heardTries !== undefined && !(Number.isInteger(p.heardTries) && p.heardTries >= 0)) ||
          (p.onScreen !== undefined && typeof p.onScreen !== 'boolean') ||
          (p.reason !== undefined && p.reason !== null && !PICK_REASONS.includes(p.reason)) ||
          (p.via !== undefined && p.via !== null && !['voice', 'screen'].includes(p.via));
        if (bad) fields.push('pick');
        else job.pick = { ...job.pick, ...clone(p) };
      }
      if (facts.partner !== undefined) {
        if (facts.partner !== null && !isObj(facts.partner)) fields.push('partner');
        else job.partner = facts.partner === null ? null : { ...(job.partner || {}), ...clone(facts.partner) };
      }
      if (facts.dispatch !== undefined) {
        if (!isObj(facts.dispatch)) fields.push('dispatch');
        else job.dispatch = { ...job.dispatch, ...clone(facts.dispatch) };
      }
      if (fields.length) return fail('invalid', { fields });
      return ignored.length ? { ignored } : undefined;
    },
    { expectedVersion },
  );
}

/* ---------- quote and the pick (sections 2 and 3) ---------- */

/** quote({opId, jobId, expectedVersion, now?, by?}): options from services.json; draft or quoted -> quoted. */
function quote({ opId, jobId, expectedVersion, now, by = 'agent' } = {}) {
  const result = change(
    opId,
    jobId,
    (job) => {
      if (!BY.includes(by)) return fail('invalid', { fields: ['by'] });
      if (!['draft', 'quoted'].includes(job.state)) return refuse(job, 'quoted', 'not_from_here');
      if (job.service === 'breakdown' && job.safety.safe === false) return fail('not_allowed', { reason: 'safety', allowedActions: ['handover'] });
      const q = quotes.options(job, { now: now ? new Date(now) : clock() });
      if (!q.ok) return q;
      job.options = q.options;
      job.details = { ...job.details, ...q.details };
      if (job.chosenOptionId && !job.options.some((o) => o.id === job.chosenOptionId)) {
        job.chosenOptionId = null;
        job.pick.via = null;
      }
      syncAmount(job);
      enter(job, 'quoted', by);
      return undefined;
    },
    { expectedVersion },
  );
  // Out of area: refused, and the job is flagged so the desk sees it.
  if (result.ok === false && result.reason === 'out_of_area') {
    const flagged = flag({ jobId, reason: 'out_of_area' });
    if (flagged.ok) result.job = flagged.job;
  }
  return result;
}

/**
 * choose({opId, jobId, optionId, via, expectedVersion?}): the pick, by voice or a
 * tap on the screen. Choosing again before paying replaces it. With
 * expectedVersion, a spoken pick and a tap at the same moment leave one choice:
 * the first wins, the second gets stale_version.
 */
function choose({ opId, jobId, optionId, via, expectedVersion } = {}) {
  return change(
    opId,
    jobId,
    (job) => {
      if (!['voice', 'screen'].includes(via)) return fail('invalid', { fields: ['via'] });
      if (job.state !== 'quoted') return fail('not_allowed', { reason: 'not_quoted', from: job.state, allowedActions: allowedMoves(job) });
      const option = job.options.find((o) => o.id === optionId);
      if (!option) return fail('invalid', { fields: ['optionId'], optionIds: job.options.map((o) => o.id) });
      if (job.chosenOptionId === optionId) return NO_CHANGE;
      job.chosenOptionId = optionId;
      job.pick.via = via;
      if (job.service === 'wash') job.details.packageId = optionId;
      if (job.service === 'battery') job.details.tier = option.tier || null;
      syncAmount(job);
      return undefined;
    },
    { expectedVersion },
  );
}

/** showOptions({opId, jobId, reason}): the screen backup (section 3). A second call changes nothing. */
function showOptions({ opId, jobId, reason } = {}) {
  return change(opId, jobId, (job) => {
    if (!PICK_REASONS.includes(reason)) return fail('invalid', { fields: ['reason'] });
    if (job.state !== 'quoted') return fail('not_allowed', { reason: 'not_quoted', from: job.state, allowedActions: allowedMoves(job) });
    if (job.pick.onScreen) return NO_CHANGE;
    job.pick = { ...job.pick, onScreen: true, reason, shownAt: iso() };
    return undefined;
  });
}

/* ---------- flags, handover, cancel, calls ---------- */

/** flag({opId, jobId, reason, note?}): added once while open; the state stays. */
function flag({ opId, jobId, reason, note } = {}) {
  return change(opId, jobId, (job) => {
    if (!FLAG_REASONS.includes(reason)) return fail('invalid', { fields: ['reason'] });
    return addFlag(job, reason, str(note) ? { note: str(note) } : {}) ? undefined : NO_CHANGE;
  });
}

/** handover({opId, jobId, reason}): flags handover, with why in note (section 7). */
function handover({ opId, jobId, reason = 'other' } = {}) {
  return flag({ opId, jobId, reason: 'handover', note: String(reason || 'other') });
}

/**
 * cancel({opId, jobId, reason, by?, via?}), following section 3 "After booking":
 *   draft, quoted                                  cancelled, nothing charged
 *   paid, dispatching, no_partner                  cancelled, then refunded
 *   assigned, en_route, partner_cancelled          the same, flagged cancelled_after_assign
 *   arrived, started, completed                    not_allowed {allowedActions: ["handover"]}
 *   cancelled, refunded                            ok, already: true (nothing changes)
 */
function cancel({ opId, jobId, reason = 'other', by = 'customer', via = 'voice' } = {}) {
  const again = replayed(opId);
  if (again) return again;
  const fields = [];
  if (!CANCEL_REASONS.includes(reason)) fields.push('reason');
  if (!CANCEL_BY.includes(by)) fields.push('by');
  if (!CANCEL_VIA.includes(via)) fields.push('via');
  if (fields.length) return fail('invalid', { fields });
  const job = get(jobId);
  if (!job) return fail('not_found', { what: 'job' });
  if (job.state === 'cancelled' || job.state === 'refunded') {
    const result = { ok: true, job, already: true, refund: job.payment.status };
    remember(opId, result);
    return result;
  }
  if (['arrived', 'started', 'completed'].includes(job.state)) {
    return fail('not_allowed', { reason: job.state === 'completed' ? 'completed' : 'partner_with_you', from: job.state, allowedActions: ['handover'] });
  }
  const cancelled = change(null, jobId, (j) => {
    if (why(j, 'cancelled')) return refuse(j, 'cancelled', why(j, 'cancelled'));
    if (['assigned', 'en_route', 'partner_cancelled'].includes(j.state)) addFlag(j, 'cancelled_after_assign');
    j.cancel = { by, via, reason, at: iso() };
    enter(j, 'cancelled', by);
    return undefined;
  });
  if (!cancelled.ok) return cancelled;
  let result = { ok: true, job: cancelled.job, refunded: false, refund: cancelled.job.payment.status };
  if (cancelled.job.payment.status === 'paid') {
    const refunded = require('./payment').refund({ opId: opId ? `${opId}:refund` : null, jobId });
    if (refunded.ok) result = { ok: true, job: refunded.job, refunded: true, refund: 'refunded', refundPaise: refunded.job.payment.amountPaise };
  }
  remember(opId, result);
  return result;
}

/** addCall({jobId, callId}): every call about the job. An answered ring takes the call that follows it. */
function addCall({ opId, jobId, callId } = {}) {
  const id = str(callId, 80);
  if (!id) return fail('invalid', { fields: ['callId'] });
  return change(opId, jobId, (job) => {
    let changed = false;
    if (!job.callId) {
      job.callId = id;
      changed = true;
    }
    if (!job.callIds.includes(id)) {
      job.callIds.push(id);
      changed = true;
      const answered = [...job.rings].reverse().find((r) => r.state === 'answered' && !r.callId);
      if (answered) answered.callId = id;
    }
    return changed ? undefined : NO_CHANGE;
  });
}

/* ---------- rings: CarFix calling the customer (section 9) ---------- */

/** ring({opId, jobId, reason}): starts a ring, or adds the reason to the one ringing. Returns ringId. */
function ring({ opId, jobId, reason } = {}) {
  return change(opId, jobId, (job) => {
    if (!RING_REASONS.includes(reason)) return fail('invalid', { fields: ['reason'] });
    const open = job.rings.find((r) => r.state === 'ringing');
    if (open) {
      if (open.reasons.includes(reason)) return same({ ringId: open.id, joined: true });
      open.reasons.push(reason);
      return { ringId: open.id, joined: true };
    }
    const id = `rg-${job.rings.length + 1}`;
    job.rings.push({ id, reasons: [reason], state: 'ringing', at: iso(), endedAt: null, callId: null });
    return { ringId: id, joined: false };
  });
}

function settleRing({ opId, jobId, ringId, state, callId }) {
  return change(opId, jobId, (job) => {
    const r = job.rings.find((x) => x.id === ringId);
    if (!r) return fail('not_found', { what: 'ring' });
    if (r.state !== 'ringing') return fail('not_allowed', { reason: 'not_ringing', ringState: r.state, allowedActions: [] });
    r.state = state;
    if (state !== 'answered') r.endedAt = iso();
    const id = str(callId, 80);
    if (id) {
      r.callId = id;
      if (!job.callIds.includes(id)) job.callIds.push(id);
      if (!job.callId) job.callId = id;
    }
    return { ringId: r.id };
  });
}

/** answerRing: the customer tapped Answer; the screen then opens the call. */
const answerRing = ({ opId, jobId, ringId } = {}) => settleRing({ opId, jobId, ringId, state: 'answered' });
/** declineRing: the customer tapped Decline; the news stays on screen. */
const declineRing = ({ opId, jobId, ringId } = {}) => settleRing({ opId, jobId, ringId, state: 'declined' });
/** endRing({opId, jobId, ringId, state: "missed"|"spoken_in_call", callId?}). */
function endRing({ opId, jobId, ringId, state, callId } = {}) {
  if (!['missed', 'spoken_in_call'].includes(state)) return replayed(opId) || fail('invalid', { fields: ['state'] });
  return settleRing({ opId, jobId, ringId, state, callId });
}

module.exports = {
  create,
  get,
  list,
  update,
  quote,
  choose,
  showOptions,
  move,
  flag,
  handover,
  cancel,
  addCall,
  ring,
  endRing,
  answerRing,
  declineRing,
  reset,
  setClock,
  qrLookup,
  MOVES,
  STATES,
  // For payment.js only: the one way a job changes.
  _internal: { change, enter, addFlag, refuse, why, fail, iso, NO_CHANGE },
};
