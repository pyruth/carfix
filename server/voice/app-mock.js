'use strict';

/**
 * An in-memory app, good enough to run the V2 demo and the tests without
 * Annamalai's real store: cases with versions, quotes from the price table,
 * a "WhatsApp" inbox per customer, desk tickets, visits with versions and
 * slots, idempotency by opId, an injectable clock and switches to simulate
 * failures.
 *
 *   const mock = createAppMock({ clock, seed: 'demo' });
 *   const app = createAppClient(mock);          // what the conductor gets
 *   mock.listInbox(customerId)                  // what the web UI reads
 *
 * Everything the engine calls follows contracts/app-commands.md. The read
 * functions after the commands (getCase, listInbox, listTickets, listVisits,
 * bookFromLink, ...) are for the web UI and the tests, not for the engine.
 * Money is integer paise; times are UTC ISO strings.
 */

const pricing = require('../pricing');
const rules = require('../rules');
const POLICY = require('../data/voice-policy.json');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const IST_MS = 5.5 * HOUR_MS;
const SLOT_STARTS = [9, 11, 13, 15, 17]; // two-hour visit windows, 9 am to 7 pm India time
const SLOT_LEAD_HOURS = 3;
const MAX_EVENTS = 500;

const clone = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const iso = (ms) => new Date(ms).toISOString();
const slug = (name) =>
  String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/* ---------- the price table (server/pricing.js) ---------- */

const ALL_CARS = pricing.CARS || pricing.catalogue.cars;

/** The car in the price table for an id ("maruti-swift"), a name, or an alias ("swift"). */
function findCar(idOrName) {
  if (!idOrName) return null;
  const hit = pricing.findCar(idOrName);
  if (hit) return hit;
  const found = rules.detectCar(rules.normalize(idOrName), true);
  return found ? ALL_CARS.find((c) => c.name === found.name) || null : null;
}

/** One quotation, worked out only from the price table. */
const priceQuote = (args) => pricing.quote(args);

/* ---------- time, in India ---------- */

/** A two-hour window starting at `hour` India time, `dayOffset` days from today (India date). */
function istWindow(nowMs, dayOffset, hour, hours = 2) {
  const istDay = Math.floor((nowMs + IST_MS) / DAY_MS);
  const start = (istDay + dayOffset) * DAY_MS + hour * HOUR_MS - IST_MS;
  return { start: iso(start), end: iso(start + hours * HOUR_MS) };
}

/** Open two-hour windows from `fromMs` on, for a week, skipping `exceptStart`. */
function openWindows(nowMs, fromMs, exceptStart) {
  const out = [];
  for (let d = 0; d < 8; d++) {
    for (const h of SLOT_STARTS) {
      const w = istWindow(nowMs, d, h);
      if (Date.parse(w.start) < fromMs || w.start === exceptStart) continue;
      out.push(w);
    }
  }
  return out;
}

/* ---------- the mock ---------- */

function createAppMock({ clock = { now: () => Date.now() }, policy = POLICY, seed = null } = {}) {
  const now = () => clock.now();
  const nowYear = () => new Date(now()).getUTCFullYear();

  const customers = new Map();
  const cases = new Map();
  const casesByCall = new Map();
  const tickets = [];
  const visits = new Map();
  const inbox = new Map();
  const events = new Map();
  const ops = new Map();
  const calls = []; // every command, in order, for tests
  const failures = new Map(); // command -> [failure, ...] to return next
  let unavailable = false; // true, or a Set of command names
  let n = 0;
  const nextId = (prefix) => `${prefix}-${++n}`;
  let refN = 1000;

  /* ----- failure switches ----- */

  function setUnavailable(value) {
    unavailable = Array.isArray(value) ? new Set(value) : Boolean(value);
  }
  function failNext(cmd, failure) {
    const f = typeof failure === 'string' ? { ok: false, error: failure } : { ok: false, ...failure };
    if (f.error === 'stale_version' && !('current' in f)) f.current = {};
    if (f.error === 'not_allowed' && !f.allowedActions) f.allowedActions = [];
    if (f.error === 'invalid' && !f.fields) f.fields = [];
    if (f.error === 'not_found' && !f.what) f.what = 'unknown';
    if (!failures.has(cmd)) failures.set(cmd, []);
    failures.get(cmd).push(f);
  }
  function injected(cmd) {
    if (unavailable === true || (unavailable instanceof Set && unavailable.has(cmd))) return { ok: false, error: 'unavailable' };
    const queue = failures.get(cmd);
    return queue && queue.length ? queue.shift() : null;
  }

  /** Run one command: failure switches, then idempotency by opId, then the work. */
  function command(cmd, arg, work) {
    const opId = arg && typeof arg === 'object' ? arg.opId : null;
    if (opId && ops.has(opId)) {
      const stored = clone(ops.get(opId));
      calls.push({ cmd, arg: clone(arg), res: stored, at: now(), replay: true });
      return stored;
    }
    const res = injected(cmd) || work();
    // Failures are not stored: the same opId may be retried after a fault.
    if (opId && res && res.ok !== false) ops.set(opId, clone(res));
    calls.push({ cmd, arg: clone(arg), res: clone(res), at: now() });
    return clone(res);
  }

  /* ----- customers and inbox ----- */

  function addCustomer({ customerId, name, phone }) {
    const c = { customerId: customerId || nextId('cust'), name: name || 'Customer', phone: phone || '' };
    customers.set(c.customerId, c);
    return clone(c);
  }
  const findCustomerByPhone = (phone) => clone([...customers.values()].find((c) => c.phone === phone) || null);
  const getCustomer = (customerId) => clone(customers.get(customerId) || null);

  function pushInbox(customerId, message) {
    const key = customerId || 'guest';
    if (!inbox.has(key)) inbox.set(key, []);
    const list = inbox.get(key);
    const m = { id: `m${list.length + 1}`, at: iso(now()), channel: 'whatsapp', simulated: true, ...message };
    list.push(m);
    return m;
  }

  /* ----- policy and catalogue ----- */

  function getPolicy() {
    return command('getPolicy', null, () => ({
      version: policy.version,
      serviceArea: { ...policy.serviceArea },
      visitFeePaise: policy.visitFeePaise,
      payment: policy.payment,
      cutoffs: { ...policy.cutoffs },
    }));
  }

  function getCatalog() {
    return command('getCatalog', null, () => ({
      version: `${policy.version}+catalogue`,
      cars: ALL_CARS.map((c) => ({
        id: c.id || slug(c.name),
        name: c.name,
        make: c.make || c.name.split(' ')[0],
        years: c.years || [1980, nowYear()],
        aliases: c.aliases || [],
        segment: c.segment,
      })),
      jobs: pricing.catalogue.jobs.map((j) => ({ code: j.code, kind: j.kind, name: j.name, keywords: j.keywords || [] })),
    }));
  }

  /* ----- cases, quotes and the link ----- */

  const caseView = (c) => clone(c);

  function putIntake(arg) {
    return command('putIntake', arg, () => {
      if (arg.vehicle.carId && !findCar(arg.vehicle.carId)) return { ok: false, error: 'invalid', fields: ['vehicle.carId'] };
      const symptoms = arg.symptoms.map((s) => ({ ...s }));
      let c = casesByCall.get(arg.callId) && cases.get(casesByCall.get(arg.callId));
      if (!c) {
        c = {
          caseId: nextId('case'),
          caseVersion: 1,
          callId: arg.callId,
          customerId: arg.customerId || null,
          lang: arg.lang,
          vehicle: { carId: arg.vehicle.carId || null, year: arg.vehicle.year ?? null },
          symptoms,
          state: 'open',
          quote: null,
          caseRef: null,
          createdAt: iso(now()),
          updatedAt: iso(now()),
        };
        cases.set(c.caseId, c);
        casesByCall.set(arg.callId, c.caseId);
        return { ok: true, caseId: c.caseId, caseVersion: c.caseVersion };
      }
      if (arg.expectedCaseVersion != null && arg.expectedCaseVersion !== c.caseVersion) {
        return { ok: false, error: 'stale_version', current: { caseVersion: c.caseVersion } };
      }
      const next = { carId: arg.vehicle.carId || null, year: arg.vehicle.year ?? null };
      const changed = JSON.stringify(next) !== JSON.stringify(c.vehicle) || JSON.stringify(symptoms) !== JSON.stringify(c.symptoms) || arg.lang !== c.lang;
      if (changed) {
        c.vehicle = next;
        c.symptoms = symptoms;
        c.lang = arg.lang;
        c.caseVersion += 1;
        c.updatedAt = iso(now());
      }
      return { ok: true, caseId: c.caseId, caseVersion: c.caseVersion };
    });
  }

  function quote(arg) {
    return command('quote', arg, () => {
      const c = cases.get(arg.caseId);
      if (!c) return { ok: false, error: 'not_found', what: 'case' };
      if (arg.expectedCaseVersion !== c.caseVersion) return { ok: false, error: 'stale_version', current: { caseVersion: c.caseVersion } };
      const jobCodes = [...new Set(c.symptoms.map((s) => s.jobCode).filter(Boolean))];
      const missing = [!c.vehicle.carId && 'vehicle.carId', c.vehicle.year == null && 'vehicle.year', !jobCodes.length && 'symptoms'].filter(Boolean);
      if (missing.length) return { ok: false, error: 'invalid', fields: missing };
      const r = priceQuote({
        carId: c.vehicle.carId,
        year: c.vehicle.year,
        jobCodes,
        visitFeePaise: policy.visitFeePaise,
        now: new Date(now()),
        city: policy.serviceArea.city,
      });
      if (!r || !r.ok) return { ok: false, error: 'not_found', what: (r && r.what) || 'job' };
      const q = {
        quoteId: nextId('quote'),
        quoteVersion: (c.quote ? c.quote.quoteVersion : 0) + 1,
        caseVersion: c.caseVersion,
        car: r.car,
        year: r.year,
        lines: r.lines,
        visitFeePaise: r.visitFeePaise,
        totalPaise: r.totalPaise,
        hasInspect: r.hasInspect,
        at: iso(now()),
      };
      c.quote = q;
      return { ok: true, quoteId: q.quoteId, quoteVersion: q.quoteVersion, lines: clone(q.lines), visitFeePaise: q.visitFeePaise, totalPaise: q.totalPaise, hasInspect: q.hasInspect };
    });
  }

  function confirm(arg) {
    return command('confirm', arg, () => {
      const c = cases.get(arg.caseId);
      if (!c) return { ok: false, error: 'not_found', what: 'case' };
      const current = { caseVersion: c.caseVersion, quoteVersion: c.quote ? c.quote.quoteVersion : null };
      if (arg.expectedCaseVersion !== c.caseVersion) return { ok: false, error: 'stale_version', current };
      if (!c.quote || c.quote.quoteVersion !== arg.quoteVersion || c.quote.caseVersion !== c.caseVersion) {
        return { ok: false, error: 'stale_version', current };
      }
      if (!c.caseRef) c.caseRef = `CF${++refN}`;
      c.state = 'link_sent';
      c.consent = { ...arg.consent, channel: arg.channel };
      const q = c.quote;
      pushInbox(c.customerId, {
        type: 'quote',
        caseRef: c.caseRef,
        lang: c.lang,
        car: q.car,
        year: q.year,
        lines: q.lines.map((l) => ({ ...l, name: pricing.jobName(l.code, c.lang) })),
        visitFeePaise: q.visitFeePaise,
        totalPaise: q.totalPaise,
        hasInspect: q.hasInspect,
        note: 'Estimate. The mechanic confirms the price before starting.',
      });
      pushInbox(c.customerId, {
        type: 'booking_link',
        caseRef: c.caseRef,
        lang: c.lang,
        url: `/book/${c.caseRef}`,
        text: 'Open to pick a time and pay the visit fee by UPI (demo).',
      });
      return { ok: true, delivery: 'queued', simulated: true, caseRef: c.caseRef };
    });
  }

  /* ----- the desk ----- */

  const openTicket = (callId) => tickets.find((tk) => tk.callId === callId && tk.state === 'queued');

  function queueOrder() {
    const waiting = tickets.filter((tk) => tk.state === 'queued');
    waiting.sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.seq - b.seq);
    return waiting;
  }

  function createHandoff(arg) {
    return command('createHandoff', arg, () => {
      const existing = openTicket(arg.callId);
      if (existing) {
        // One open ticket per call: a second request updates it. An emergency
        // makes it urgent, which moves it to the front of the queue.
        if (arg.kind === 'emergency' || arg.urgent) {
          existing.urgent = true;
          existing.kind = 'emergency';
        }
        Object.assign(existing, {
          triggerPhrase: arg.triggerPhrase || existing.triggerPhrase,
          vehicle: arg.vehicle ?? existing.vehicle,
          symptoms: arg.symptoms,
          corrections: arg.corrections,
          lastQuestion: arg.lastQuestion ?? existing.lastQuestion,
          transcript: arg.transcript || existing.transcript,
          updatedAt: iso(now()),
        });
        return { ok: true, ticketId: existing.ticketId, state: 'queued' };
      }
      const tk = {
        ticketId: nextId('ticket'),
        seq: n,
        callId: arg.callId,
        caseId: arg.caseId || null,
        kind: arg.kind,
        urgent: Boolean(arg.urgent),
        triggerPhrase: arg.triggerPhrase,
        lang: arg.lang,
        vehicle: arg.vehicle || null,
        symptoms: arg.symptoms,
        corrections: arg.corrections,
        lastQuestion: arg.lastQuestion || null,
        quoteId: arg.quoteId || null,
        transcript: arg.transcript || [],
        phone: arg.phone || null,
        state: 'queued',
        createdAt: iso(now()),
        updatedAt: iso(now()),
      };
      tickets.push(tk);
      return { ok: true, ticketId: tk.ticketId, state: 'queued' };
    });
  }

  function setHandoffState(arg) {
    return command('setHandoffState', arg, () => {
      const tk = tickets.find((x) => x.ticketId === arg.ticketId);
      if (!tk) return { ok: false, error: 'not_found', what: 'ticket' };
      tk.state = arg.state;
      tk.updatedAt = iso(now());
      return { ok: true };
    });
  }

  /* ----- events ----- */

  function postEvents(callId, list) {
    try {
      if (!events.has(callId)) events.set(callId, []);
      const store = events.get(callId);
      for (const e of Array.isArray(list) ? list : []) store.push(clone(e));
      if (store.length > MAX_EVENTS) store.splice(0, store.length - MAX_EVENTS);
    } catch {
      /* never throws */
    }
  }

  /* ----- visits ----- */

  function visitView(v) {
    const startMs = Date.parse(v.window.start);
    const freeUntil = startMs - policy.cutoffs.freeChangeHours * HOUR_MS;
    const late = now() > freeUntil;
    const upcoming = v.state === 'booked' && startMs > now();
    const allowedActions = !upcoming ? [] : v.locked ? ['confirm'] : ['confirm', 'reschedule', 'cancel'];
    return {
      visitId: v.visitId,
      visitVersion: v.visitVersion,
      car: clone(v.car),
      window: { ...v.window },
      feePaidPaise: v.feePaidPaise,
      freeChangeUntil: iso(freeUntil),
      recipient: { ...v.recipient },
      allowedActions,
      consequences: {
        cancel: { retainedPaise: late ? v.feePaidPaise : 0 },
        lateReschedule: { forfeitPaise: late ? v.feePaidPaise : 0 },
      },
      state: v.state,
      confirmed: v.confirmed,
      caseRef: v.caseRef || null,
    };
  }

  /**
   * A booked visit for the demo and the tests. `start` is an ISO time, or
   * {dayOffset, hour} in India time (tomorrow 11 am = {dayOffset:1, hour:11}).
   */
  function addVisit({ customerId, carId = 'maruti-swift', carName, year = 2019, start = { dayOffset: 1, hour: 11 }, hours = 2, feePaidPaise = policy.visitFeePaise, locked = false, caseRef = null, address = null }) {
    const customer = customers.get(customerId);
    if (!customer) throw new Error(`no customer ${customerId}`);
    const car = findCar(carName || carId);
    const window = typeof start === 'string' ? { start, end: iso(Date.parse(start) + hours * HOUR_MS) } : istWindow(now(), start.dayOffset, start.hour, hours);
    const v = {
      visitId: nextId('visit'),
      visitVersion: 1,
      customerId,
      car: car ? { carId: car.id, name: car.name } : { carId: null, name: carName || carId },
      year,
      window,
      address,
      feePaidPaise,
      state: 'booked',
      confirmed: false,
      locked,
      caseRef,
      recipient: { name: customer.name, phone: customer.phone },
      history: [],
    };
    visits.set(v.visitId, v);
    return visitView(v);
  }

  function upcomingVisits(arg) {
    return command('upcomingVisits', arg, () =>
      [...visits.values()]
        .filter((v) => v.customerId === arg.customerId && v.state === 'booked' && Date.parse(v.window.start) > now())
        .sort((a, b) => Date.parse(a.window.start) - Date.parse(b.window.start))
        .map((v) => ({ visitId: v.visitId, visitVersion: v.visitVersion, car: clone(v.car), window: { ...v.window } })),
    );
  }

  function getVisit(visitId) {
    return command('getVisit', visitId, () => {
      const v = visits.get(visitId);
      return v ? visitView(v) : { ok: false, error: 'not_found', what: 'visit' };
    });
  }

  function slotsFor(v) {
    const view = visitView(v);
    const impact = view.consequences.lateReschedule.forfeitPaise;
    return openWindows(now(), now() + SLOT_LEAD_HOURS * HOUR_MS, v.window.start)
      .slice(0, 6)
      .map((w) => ({ slotId: `slot-${w.start}`, window: w, priceImpactPaise: impact }));
  }

  function visitSlots(visitId) {
    return command('visitSlots', visitId, () => {
      const v = visits.get(visitId);
      return v ? slotsFor(v) : { ok: false, error: 'not_found', what: 'visit' };
    });
  }

  function visitAction(arg) {
    return command('visitAction', arg, () => {
      const v = visits.get(arg.visitId);
      if (!v) return { ok: false, error: 'not_found', what: 'visit' };
      if (arg.expectedVisitVersion !== v.visitVersion) return { ok: false, error: 'stale_version', current: { visitVersion: v.visitVersion } };
      const view = visitView(v);
      if (!view.allowedActions.includes(arg.action)) return { ok: false, error: 'not_allowed', allowedActions: view.allowedActions };
      const customerId = v.customerId;
      if (arg.action === 'reschedule') {
        const slot = slotsFor(v).find((s) => s.slotId === arg.slotId);
        if (!slot) return { ok: false, error: 'invalid', fields: ['slotId'] };
        v.history.push({ action: 'reschedule', from: v.window, to: slot.window, at: iso(now()), consent: arg.consent, forfeitPaise: slot.priceImpactPaise });
        v.window = { ...slot.window };
        v.visitVersion += 1;
        pushInbox(customerId, { type: 'visit_moved', visitId: v.visitId, window: { ...v.window }, forfeitPaise: slot.priceImpactPaise });
        return { ok: true, visitVersion: v.visitVersion, window: { ...v.window } };
      }
      if (arg.action === 'cancel') {
        const retained = view.consequences.cancel.retainedPaise;
        v.history.push({ action: 'cancel', at: iso(now()), consent: arg.consent, retainedPaise: retained });
        v.state = 'cancelled';
        v.visitVersion += 1;
        pushInbox(customerId, { type: 'visit_cancelled', visitId: v.visitId, refundPaise: v.feePaidPaise - retained, retainedPaise: retained, simulated: true });
        return { ok: true, visitVersion: v.visitVersion };
      }
      v.history.push({ action: 'confirm', at: iso(now()), consent: arg.consent });
      v.confirmed = true;
      v.visitVersion += 1;
      return { ok: true, visitVersion: v.visitVersion, window: { ...v.window } };
    });
  }

  /* ----- the booking link (web UI) ----- */

  /** Windows the booking page can offer for a new visit. */
  const bookingSlots = () =>
    openWindows(now(), now() + SLOT_LEAD_HOURS * HOUR_MS, null)
      .slice(0, 8)
      .map((w) => ({ slotId: `slot-${w.start}`, window: w, priceImpactPaise: 0 }));

  /** The customer opens the link, picks a slot and pays the visit fee by demo UPI: a booked visit. */
  function bookFromLink({ caseRef, slotId, address }) {
    const c = [...cases.values()].find((x) => x.caseRef === caseRef);
    if (!c) return { ok: false, error: 'not_found', what: 'case' };
    if (c.state === 'booked') return { ok: false, error: 'not_allowed', allowedActions: [] };
    const slot = bookingSlots().find((s) => s.slotId === slotId);
    if (!slot) return { ok: false, error: 'invalid', fields: ['slotId'] };
    let customerId = c.customerId;
    if (!customerId || !customers.has(customerId)) customerId = addCustomer({ name: 'Guest', phone: '' }).customerId;
    const view = addVisit({ customerId, carId: c.vehicle.carId, year: c.vehicle.year, start: slot.window.start, feePaidPaise: policy.visitFeePaise, caseRef, address: address || null });
    const v = visits.get(view.visitId);
    v.caseId = c.caseId;
    v.jobs = c.symptoms.map((s) => s.jobCode).filter(Boolean);
    v.payment = { method: 'demo_upi', simulated: true, paidPaise: policy.visitFeePaise, at: iso(now()) };
    c.state = 'booked';
    c.visitId = v.visitId;
    pushInbox(customerId, { type: 'booking_confirmed', caseRef, visitId: v.visitId, window: { ...v.window }, paidPaise: policy.visitFeePaise });
    return { ok: true, visit: visitView(v) };
  }

  /* ----- reads for the web UI and tests ----- */

  const getCase = (idOrRef) => caseView(cases.get(idOrRef) || [...cases.values()].find((c) => c.caseRef === idOrRef) || null);
  const getCaseByCall = (callId) => (casesByCall.has(callId) ? caseView(cases.get(casesByCall.get(callId))) : null);
  const listInbox = (customerId) => clone(inbox.get(customerId || 'guest') || []);
  const listTickets = () => {
    const order = queueOrder();
    return clone(tickets.map((tk) => ({ ...tk, position: tk.state === 'queued' ? order.indexOf(tk) + 1 : null })));
  };
  const listVisits = (customerId) => [...visits.values()].filter((v) => !customerId || v.customerId === customerId).map(visitView);
  const listEvents = (callId) => clone(events.get(callId) || []);

  /* ----- demo data ----- */

  function seedDemo() {
    const priya = addCustomer({ customerId: 'cust-priya', name: 'Priya', phone: '+919800000001' });
    addVisit({ customerId: priya.customerId, carId: 'maruti-swift', year: 2019, start: { dayOffset: 1, hour: 11 } });
    const arjun = addCustomer({ customerId: 'cust-arjun', name: 'Arjun', phone: '+919800000002' });
    addVisit({ customerId: arjun.customerId, carName: 'Hyundai Creta', year: 2021, start: { dayOffset: 1, hour: 9 } });
    addVisit({ customerId: arjun.customerId, carName: 'Maruti Baleno', year: 2018, start: { dayOffset: 2, hour: 15 } });
    addCustomer({ customerId: 'cust-meena', name: 'Meena', phone: '+919800000003' });
    const ravi = addCustomer({ customerId: 'cust-ravi', name: 'Ravi', phone: '+919800000004' });
    addVisit({ customerId: ravi.customerId, carName: 'Honda City', year: 2017, start: { dayOffset: 1, hour: 13 }, locked: true });
  }
  if (seed === 'demo') seedDemo();

  return {
    // the commands (contracts/app-commands.md)
    getPolicy,
    getCatalog,
    putIntake,
    quote,
    confirm,
    createHandoff,
    setHandoffState,
    postEvents,
    upcomingVisits,
    getVisit,
    visitSlots,
    visitAction,
    // the web UI
    getCase,
    getCaseByCall,
    listInbox,
    listTickets,
    listVisits,
    listEvents,
    bookingSlots,
    bookFromLink,
    // setup and switches
    addCustomer,
    findCustomerByPhone,
    getCustomer,
    addVisit,
    seedDemo,
    setUnavailable,
    failNext,
    calls,
    policy,
  };
}

module.exports = { createAppMock, priceQuote, findCar, istWindow };
