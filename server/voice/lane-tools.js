'use strict';

/**
 * The tools Gemini must use on the hybrid lane. Gemini talks; these decide.
 * Every price, time, booking, city check, handoff and ending comes from here,
 * backed by the same code the cascade uses (rules.js, bookings.js, pricing.js).
 *
 *   const t = createLaneTools({ callId, onTransfer, onEnd });
 *   t.declarations            the function declarations for the Gemini setup
 *   await t.run(name, args)   one tool call -> { ok, …facts, say_language }
 *   t.setLanguage(lang)       en | hi | ta (the caller's language; Tanglish is ta)
 *   t.heard(text)             one finished turn of the caller's words (book_visit needs a yes in it)
 *   t.safetyLine(lang?)       the exact safety line (prompts.js 'safety') Gemini is told to say
 *
 * The call state is call.js's own call object (call.getCall(callId)): the tools
 * write the same fields call.js writes (problemText, job, jobs, jobCodes, car, area,
 * offer, offered, booking, bookingsMade, status, step, handoffReason, handoffNote,
 * notServed), so the desk, the customer app, the saved call history and a switch
 * to the cascade mid-call all see one call. What only this lane needs (car tries,
 * the slots offered by id, whether the call was transferred) is in t.lane.
 *
 * Results are short facts plus `action` (what the model should do next), never
 * long prose: the model words it in the caller's language.
 */

const realCall = require('../call');
const realBookings = require('../bookings');
const pricing = require('../pricing');
const rules = require('../rules');
const config = require('../config');
const P = require('./prompts');
const { say } = require('../phrases');

const LANE_LANGS = ['en', 'hi', 'ta'];
const MAX_JOBS = 3;
const MAX_CAR_TRIES = 3; // the same rule as call.js: after three misses the car is 'Unclear'
const HOLD_MS = 3 * 60 * 1000; // an offered time is held this long (call.js HOLD_MS)
const MAX_BOOKINGS = 2; // bookings on one call: one per car (call.js MAX_BOOKINGS)
const HANDOFF_REASONS = ['emergency', 'caller_asked', 'complaint', 'complex', 'unsure', 'frustrated', 'off_topic', 'no_coverage', 'language'];
const PARTS = ['morning', 'afternoon', 'evening'];
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const rupees = (n) => `₹${new Intl.NumberFormat('en-IN').format(n)}`;

const JOB_LIST = pricing.catalogue.jobs.map((j) => `${j.code} (${pricing.jobName(j.code, 'en')})`).join(', ');

const DECLARATIONS = [
  {
    name: 'identify_problem',
    description:
      'Match what the caller says is wrong with the car to our job list. Call it whenever the caller describes a problem (again for each new problem: problems are added, not replaced). Also flags emergencies and work we hand to a person.',
    parameters: {
      type: 'OBJECT',
      properties: {
        description: { type: 'STRING', description: "The problem in the caller's words, translated to plain English." },
        job_code: { type: 'STRING', description: `Your best match from our list, if any: ${JOB_LIST}.` },
        caller_language: { type: 'STRING', enum: LANE_LANGS, description: 'The language the caller speaks: en, hi or ta (Tamil written in English letters is ta).' },
      },
      required: ['description'],
    },
  },
  {
    name: 'identify_car',
    description: 'Find the car model the caller named (brand and model, optionally the year or just the size such as "an SUV").',
    parameters: {
      type: 'OBJECT',
      properties: { said: { type: 'STRING', description: 'What the caller said about the car, in English letters, e.g. "Maruti Swift 2017".' } },
      required: ['said'],
    },
  },
  {
    name: 'check_area',
    description: 'Check where the car is. We only work in Bengaluru.',
    parameters: {
      type: 'OBJECT',
      properties: {
        said: { type: 'STRING', description: 'The area or locality the caller named, in English letters, e.g. "Indiranagar".' },
        city: { type: 'STRING', description: 'The city, if the caller named one.' },
      },
      required: ['said'],
    },
  },
  {
    name: 'get_quote',
    description: 'The price for the problems, car and area found so far. The only source of any price.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'find_slots',
    description: 'Up to three free visit times, held for this caller for a few minutes. The only source of any time.',
    parameters: {
      type: 'OBJECT',
      properties: {
        day: { type: 'STRING', description: 'A day the caller asked for: today, tomorrow, a weekday name, or a date YYYY-MM-DD.' },
        part: { type: 'STRING', enum: PARTS, description: 'Part of the day the caller asked for.' },
      },
    },
  },
  {
    name: 'book_visit',
    description:
      'Book the visit at one of the times find_slots returned. Only after you asked "Shall I book it?" and the caller answered yes: the tool checks the caller\'s own words and refuses without a yes. A second car on the same call can be booked too.',
    parameters: { type: 'OBJECT', properties: { slot_id: { type: 'STRING', description: 'The slot_id from find_slots.' } }, required: ['slot_id'] },
  },
  {
    name: 'transfer_to_desk',
    description: 'Hand the call to a person on our team. Use at once for an emergency, a complaint, work we do not quote, or when the caller asks for a person. After this, say nothing more.',
    parameters: {
      type: 'OBJECT',
      properties: {
        reason: { type: 'STRING', enum: HANDOFF_REASONS },
        note: { type: 'STRING', description: 'One line for the team, in English.' },
      },
      required: ['reason'],
    },
  },
  {
    name: 'end_call',
    description: 'End the call when the caller has nothing more. Call it first, then say one short goodbye.',
    parameters: { type: 'OBJECT', properties: {} },
  },
];

/** "today", "tomorrow", "friday", "2026-12-15" -> days from today (0 = today), or null. */
function dayOffset(day, bookings) {
  const d = String(day || '').trim().toLowerCase();
  if (!d) return null;
  if (d === 'today') return 0;
  if (d === 'tomorrow') return 1;
  if (/day after/.test(d)) return 2;
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
    const n = bookings.dayOffset(d);
    return n >= 0 ? n : null;
  }
  const wd = WEEKDAYS.findIndex((w) => d.startsWith(w.slice(0, 3)));
  if (wd < 0) return null;
  const today = bookings.istDate();
  for (let k = 0; k < 7; k++) {
    if (new Date(`${bookings.addDays(today, k)}T00:00:00Z`).getUTCDay() === wd) return k;
  }
  return null;
}

/** The safety line the cascade says on an emergency handoff (prompts.js 'safety'), in one of our languages. */
function safetyLine(lang = 'en') {
  return P.text('safety', LANE_LANGS.includes(lang) ? lang : 'en');
}

function createLaneTools({ callId, call = realCall, bookings = realBookings, onTransfer = () => {}, onEnd = () => {}, log = console } = {}) {
  // callerTurns: the caller's turns since find_slots last offered times (book_visit needs a yes in the last).
  // justBooked: a visit was just booked; no other until the caller names another car or problem.
  // fresh: the next problem starts a new booking's job list (a second car).
  // emergency: { lang, at } once a tool flagged danger (the conductor checks Gemini said the safety line).
  const lane = { carTries: 0, offered: [], transferred: null, ending: false, lastTool: null, callerTurns: [], justBooked: false, fresh: false, emergency: null };
  const c = () => call.getCall(callId);
  const lang = () => {
    const x = c();
    return x && LANE_LANGS.includes(x.lang) ? x.lang : 'en';
  };
  const reply = (fields) => ({ ...fields, say_language: lang() });

  /** The step call.js would be at, from what is known (shown on the desk; used by a switch to the cascade). */
  function setStep(x) {
    if (x.status !== 'in_progress') return;
    if (x.booking && lane.justBooked) x.step = 'anythingElse';
    else if (!x.job) x.step = 'problem';
    else if (!x.car) x.step = 'car';
    else if (!x.area) x.step = 'area';
    else if (x.offer && x.offer.slot) x.step = 'choose';
    else x.step = 'area';
  }

  function missing(x) {
    return [!x.job && 'problem', !x.car && 'car', !x.area && 'area'].filter(Boolean);
  }

  function nextAction(x) {
    if (!x.job) return 'Ask what is wrong with the car.';
    if (!x.car) return 'Ask which car it is.';
    if (!x.area) return 'Ask which area of Bengaluru the car is in.';
    return 'Call get_quote, then find_slots.';
  }

  /* ---------- the tools ---------- */

  function identifyProblem({ description, job_code: jobCode, caller_language: callerLang } = {}) {
    const x = c();
    if (callerLang) setLanguage(callerLang);
    const said = String(description || '').trim().slice(0, 400);
    if (!said && !jobCode) return reply({ ok: false, error: 'no_description', action: 'Ask what is wrong with the car.' });
    const u = rules.ruleUnderstand(said, 'problem');
    x.problemText = [x.problemText, said].filter(Boolean).join(' ').slice(0, 400);
    if (u.emergency && !u.emergencyNegated) return emergencyReply();
    if (u.wantsHuman) return reply({ ok: true, wants_person: true, action: 'Call transfer_to_desk with reason caller_asked.' });
    if (u.complaint) return reply({ ok: true, complaint: true, action: 'Call transfer_to_desk with reason complaint now.' });
    if (u.complex) return reply({ ok: true, complex: true, action: 'This work is quoted by a person: call transfer_to_desk with reason complex.' });
    let codes = rules.detectJobs(said);
    if (!codes.length && jobCode && pricing.getJob(String(jobCode).trim().toUpperCase())) codes = [String(jobCode).trim().toUpperCase()];
    if (!codes.length) {
      x.misses = (x.misses || 0) + 1;
      return reply({ ok: false, found: false, tries: x.misses, action: 'Not one of our jobs yet. Ask the caller to describe the problem again, in other words (what they see, hear or feel).' });
    }
    if (lane.fresh) {
      // The first visit is booked: this problem starts the next booking (call.js startNextBooking).
      lane.fresh = false;
      lane.justBooked = false;
      x.prevJobs = x.jobs.length ? [...x.jobs] : x.job ? [x.job] : null;
      x.jobs = [];
      x.job = null;
      x.offer = null;
    }
    const before = x.jobs.length ? x.jobs : x.job ? [x.job] : [];
    const jobs = [...new Set([...before, ...codes])].slice(0, MAX_JOBS);
    x.job = jobs[0];
    x.jobs = jobs;
    x.jobCodes = [...jobs];
    x.confidence = u.confidence;
    x.misses = 0;
    if (x.offer) x.offer = null; // a new problem changes the price
    setStep(x);
    return reply({
      ok: true,
      jobs: jobs.map((code) => {
        const j = pricing.getJob(code);
        return { code, name: pricing.jobName(code, lang()), needs_inspection: j.kind === 'inspect', at: j.where };
      }),
      have: { car: Boolean(x.car), area: Boolean(x.area) },
      action: nextAction(x),
    });
  }

  /**
   * Danger: Gemini says the safety line itself at once, in the caller's language (the
   * cascade's own words, prompts.js 'safety'), then hands over. The cascade's handoff
   * line follows without the safety line when Gemini already said it.
   */
  function emergencyReply() {
    const l = lang();
    lane.emergency = { lang: l, at: Date.now() };
    const line = safetyLine(l);
    return reply({
      ok: true,
      emergency: true,
      safety_line: line,
      action: `Danger. Right now, before anything else, say exactly this, in these words: "${line}" Then at once call transfer_to_desk with reason emergency. Say nothing else.`,
    });
  }

  function carUnclear() {
    return { name: 'Unclear', segment: pricing.catalogue.defaultSegment, known: false, missing: true, unclear: true };
  }

  function identifyCar({ said } = {}) {
    const x = c();
    const norm = rules.normalize(String(said || '').slice(0, 120));
    const found = norm ? rules.detectCar(norm, true) : null;
    if (found) {
      x.car = { name: found.name, segment: found.segment, known: true };
      lane.justBooked = false; // another car after a booking: it can be booked too (same problem, unless a new one is named)
      const year = rules.detectYear(norm);
      if (year) x.carYear = { year };
      lane.carTries = 0;
      if (x.offer) x.offer = null;
      setStep(x);
      return reply({ ok: true, car: found.name, segment: found.segment, year: year || null, action: nextAction(x) });
    }
    const size = norm ? rules.detectCarSize(norm) : null;
    if (size) {
      x.car = { name: 'Not given', segment: size, known: false, missing: true, size };
      setStep(x);
      return reply({ ok: true, car: null, segment: size, action: nextAction(x) });
    }
    lane.carTries += 1;
    x.carAsks = lane.carTries;
    if (lane.carTries >= MAX_CAR_TRIES) {
      x.car = carUnclear();
      setStep(x);
      return reply({ ok: true, car: 'Unclear', tries: lane.carTries, action: 'Say you will go ahead without the model; the price will be a range for all car sizes. Then go on.' });
    }
    return reply({ ok: false, found: false, tries: lane.carTries, action: 'Not found. Ask again in other words: the brand and the model name.' });
  }

  function notServed(x, place) {
    if (!x.notServed) {
      try {
        bookings.addNotServiceable({
          source: 'call',
          callId: x.id,
          customerId: x.customer && x.customer.id,
          phone: x.customer && x.customer.phone,
          name: x.customer && x.customer.name,
          city: place,
          problem: x.problemSummary || x.problemText,
          lang: x.lang,
        });
      } catch (err) {
        log.warn(`[lane-tools] not-serviceable list: ${err.message}`);
      }
    }
    x.notServed = true;
    x.offer = null;
    const cities = pricing.servedCities().map((id) => pricing.cityName(id, lang())).join(', ');
    return reply({ ok: true, served: false, we_serve: cities, action: `We only work in ${cities} for now. Say so kindly, then ask if there is anything else.` });
  }

  function checkArea({ said, city } = {}) {
    const x = c();
    const place = String(said || '').trim().slice(0, 80);
    const cityText = String(city || '').trim().slice(0, 60);
    const norm = rules.normalize(`${place} ${cityText}`);
    const area = rules.detectArea(norm);
    const cityId = rules.detectCity(norm) || (cityText ? rules.detectCity(rules.normalize(cityText)) : null);
    const served = pricing.servedCities();
    if (area && (!cityId || cityId === area.city)) {
      if (!pricing.isServed(area.city)) return notServed(x, `${area.name}, ${pricing.cityName(area.city)}`);
      x.area = { name: area.name, zone: area.zone, city: area.city, known: true };
    } else if (cityId && !pricing.isServed(cityId)) {
      return notServed(x, [place, pricing.cityName(cityId)].filter(Boolean).join(', '));
    } else if (cityText && !cityId) {
      return notServed(x, [place, cityText].filter(Boolean).join(', ')); // a city we do not know at all
    } else if (place) {
      // An area we do not know, in our city: kept as said (call.js does the same with one city).
      const only = cityId || (served.length === 1 ? served[0] : null);
      if (!only) return reply({ ok: false, action: 'Ask which city the car is in.' });
      x.area = { name: place, zone: null, city: only, known: false };
    } else {
      return reply({ ok: false, action: 'Ask which area the car is in.' });
    }
    if (x.offer) x.offer = null;
    setStep(x);
    return reply({ ok: true, served: true, area: x.area.name, known_area: x.area.known, action: nextAction(x) });
  }

  function getQuote() {
    const x = c();
    const gaps = missing(x);
    if (gaps.length) return reply({ ok: false, missing: gaps, action: nextAction(x) });
    if (x.notServed && !(x.area && pricing.isServed(x.area.city))) return reply({ ok: false, not_served: true, action: 'We do not work there. Do not quote.' });
    const codes = x.jobs.length ? x.jobs : [x.job];
    let est = bookings.estimate({ codes, segment: x.car.segment, city: x.area.city });
    if (!est) return reply({ ok: false, error: 'no_price', action: 'Call transfer_to_desk with reason no_coverage.' });
    if (x.car.unclear) {
      const all = Object.keys(pricing.catalogue.segments).map((segment) => bookings.estimate({ codes, segment, city: x.area.city }));
      est = { ...est, low: Math.min(...all.map((e) => e.low)), high: Math.max(...all.map((e) => e.high)) };
    }
    x.offer = { ...est, codes, slot: (x.offer && x.offer.slot) || null };
    setStep(x);
    const jobs = codes.map((code) => pricing.jobName(code, lang()));
    const common = { ok: true, jobs, kind: est.kind, at: est.where, car_unclear: Boolean(x.car.unclear) };
    if (est.kind === 'inspect') {
      return reply({
        ...common,
        visit_fee: rupees(est.visitFee),
        action: `Say the exact cost is known only after the mechanic checks the car, and the visit fee is ${rupees(est.visitFee)}. Then call find_slots.`,
      });
    }
    return reply({
      ...common,
      low: rupees(est.low),
      high: rupees(est.high),
      action: `Say it costs between ${rupees(est.low)} and ${rupees(est.high)}${est.where === 'workshop' ? ', done at a partner workshop with pickup' : ''}. Then call find_slots.`,
    });
  }

  function findSlots({ day, part } = {}) {
    const x = c();
    if (!x.area || !pricing.isServed(x.area.city)) return reply({ ok: false, missing: ['area'], action: nextAction(x) });
    if (!x.offer) return reply({ ok: false, action: 'Call get_quote first.' });
    const city = x.area.city;
    const area = x.area.missing ? null : x.area;
    const want = { day: dayOffset(day, bookings), part: PARTS.includes(part) ? part : null };
    bookings.releaseHoldsFor(x.id);
    let list = bookings.nextFreeSlots({ city, area, count: 3, day: want.day, part: want.part, holder: x.id }) || [];
    const exact = list.length > 0 || (want.day === null && !want.part);
    if (!list.length && (want.day !== null || want.part)) list = bookings.nextFreeSlots({ city, area, count: 3, holder: x.id }) || [];
    list = list
      .map((slot) => {
        const res = bookings.holdSlot({ slot, city, area, holder: x.id, ttlMs: HOLD_MS }) || {};
        return res.hold ? { ...slot, mechanicId: res.hold.mechanicId, holdId: res.hold.id } : null;
      })
      .filter(Boolean);
    if (!list.length) {
      x.offered = [];
      return reply({ ok: false, none: true, action: 'No mechanic is free in the next two weeks. Say so, and offer to connect them to our team (transfer_to_desk, reason no_coverage) if they want.' });
    }
    lane.offered = list.map((slot, i) => ({ id: `${slot.date}T${String(slot.startHour).padStart(2, '0')}`, slot, n: i }));
    lane.callerTurns = []; // a yes counts only after these times were offered
    x.offered = list;
    x.offer.slot = list[0];
    setStep(x);
    return reply({
      ok: true,
      asked_time_free: exact,
      slots: lane.offered.map((o) => ({ slot_id: o.id, label: bookings.slotLabelFull(lang(), o.slot) })),
      action: `${exact ? '' : 'Nothing free then; these are the next free times. '}Offer these times (weekday and date as given) and ask which one suits, then ask "Shall I book it?". Call book_visit only after the caller says yes.`,
    });
  }

  /**
   * Did the caller say yes? Their last turn since the times were offered, read by the
   * cascade's own rules (all languages): 'yes', 'no' or null (not clear).
   */
  function callerAnswer() {
    const last = lane.callerTurns[lane.callerTurns.length - 1];
    if (!last) return null;
    return rules.ruleUnderstand(last, 'choose').yesNo || null;
  }

  /** This car already has a visit at this very time (this call, or another call of this customer). call.js sameCarVisit + book(). */
  function sameCarSameTime(x, slot) {
    if (!x.car || x.car.missing || x.car.unclear) return null;
    const at = (s) => s && s.date === slot.date && s.startHour === slot.startHour;
    const mine = x.bookingsMade.map((m) => m.id);
    let theirs = [];
    try {
      if (x.customer && x.customer.id) theirs = (bookings.bookingsForCustomer(x.customer.id) || []).map((v) => v.id);
    } catch {
      theirs = [];
    }
    for (const id of new Set([...mine, ...theirs])) {
      const b = bookings.getBooking(id);
      if (b && ['booked', 'confirmed'].includes(b.status) && b.car && b.car.name === x.car.name && at(b.slot)) return b;
    }
    return null;
  }

  function bookVisit({ slot_id: slotId } = {}) {
    const x = c();
    if (x.bookingsMade.length >= MAX_BOOKINGS) return reply({ ok: false, already: x.bookingsMade.map((b) => b.id), action: 'Two visits are booked on this call already, the most we book on one call. Ask if there is anything else.' });
    if (lane.justBooked) return reply({ ok: false, already: x.booking.id, action: 'That visit is booked already. For another car, call identify_car (and identify_problem) for it first.' });
    if (!x.offer) return reply({ ok: false, action: 'Call get_quote first.' });
    const pick = lane.offered.find((o) => o.id === String(slotId || '').trim()) || (lane.offered.length === 1 ? lane.offered[0] : null);
    if (!pick) return reply({ ok: false, error: 'unknown_slot', offered: lane.offered.map((o) => o.id), action: 'Use a slot_id from find_slots (call it again if needed).' });
    // Never booked without the caller's own yes (their words, not the model's reading of them).
    const answer = callerAnswer();
    if (answer === 'no') return reply({ ok: false, error: 'caller_said_no', action: 'The caller said no. Do not book. Ask which time suits them instead, or if there is anything else.' });
    if (answer !== 'yes') {
      return reply({ ok: false, error: 'no_yes_heard', action: 'Not booked: the caller has not said yes to this time. Say the time again and ask "Shall I book it?", then wait for their answer.' });
    }
    const same = sameCarSameTime(x, pick.slot);
    if (same) {
      bookings.releaseHoldsFor(x.id);
      lane.offered = [];
      return reply({ ok: false, error: 'same_car_same_time', booking_id: same.id, action: `This car already has a visit booked at this time (${same.id}). Say so; do not book it again. Ask if there is anything else.` });
    }
    const o = x.offer;
    o.slot = pick.slot;
    const carName = x.car.unclear ? 'Unclear' : x.car.missing ? 'Not given' : x.car.name;
    const result = bookings.createBooking({
      source: 'call',
      callId: x.id,
      lang: x.lang,
      customer: x.customer ? { id: x.customer.id } : null,
      problem: x.problemText,
      summary: x.problemSummary,
      transcript: x.transcript,
      codes: o.codes,
      car: { name: carName, segment: x.car.segment },
      city: x.area.city,
      area: { name: x.area.missing ? null : x.area.name, zone: x.area.zone || null },
      slot: o.slot,
      holdId: o.slot.holdId || null,
      ...(x.carYear ? { carYear: x.carYear.year } : {}),
    });
    if (result.error === 'slot_taken') {
      lane.offered = lane.offered.filter((p) => p !== pick);
      return reply({ ok: false, taken: true, action: 'That time was just taken. Say so and call find_slots again.' });
    }
    if (result.error) return reply({ ok: false, error: result.error, action: 'Call transfer_to_desk with reason unsure.' });
    const b = result.booking;
    const mechanic = bookings.getMechanic(b.mechanicId);
    const slotEn = bookings.slotLabel('en', b.slot);
    x.booking = { id: b.id, mechanic: mechanic.firstName, years: mechanic.years, slot: slotEn };
    x.bookingsMade.push({ ...x.booking, car: carName, codes: [...o.codes] });
    if (x.customer && !x.area.missing) x.customer.lastArea = { name: x.area.name, zone: x.area.zone, city: x.area.city };
    x.lastSlot = b.slot;
    lane.offered = [];
    lane.callerTurns = [];
    lane.justBooked = true;
    lane.fresh = true;
    setStep(x);
    return reply({
      ok: true,
      booking_id: b.id,
      mechanic: mechanic.firstName,
      slot: bookings.slotLabelFull(lang(), b.slot),
      at: o.where,
      action: `Confirm: the booking id, the mechanic first name, and the time with the weekday and date exactly as given. Then ask if there is anything else${x.bookingsMade.length < MAX_BOOKINGS ? ' (another car can be booked on this call too)' : ''}.`,
    });
  }

  /** The same fields call.js's handoff() sets, so the desk sees a handed-over call. */
  function transferToDesk({ reason, note } = {}) {
    const x = c();
    const why = HANDOFF_REASONS.includes(reason) ? reason : 'unsure';
    bookings.releaseHoldsFor(x.id);
    x.offered = [];
    x.status = 'handoff';
    x.step = 'handoff';
    x.handoffReason = why;
    x.endedAt = Date.now();
    x.handedAt = x.endedAt;
    const lastWords = x.problemText || x.transcript.filter((t) => t.who === 'caller').map((t) => t.text).pop() || '';
    x.handoffNote = [
      note && String(note).slice(0, 200),
      lastWords && `Caller said: "${lastWords.slice(0, 200)}".`,
      x.job && `Likely job: ${(x.jobs.length ? x.jobs : [x.job]).map((code) => pricing.jobName(code, 'en')).join(' and ')}.`,
      x.car && !x.car.missing && `Car: ${x.car.name}.`,
      x.area && !x.area.missing && `Area: ${x.area.name}.`,
      x.bookingsMade.length && `Already booked on this call: ${x.bookingsMade.map((b) => b.id).join(', ')}.`,
      `Speaks ${{ en: 'English', hi: 'Hindi', ta: 'Tamil' }[x.lang] || x.lang}.`,
    ]
      .filter(Boolean)
      .join(' ');
    lane.transferred = { reason: why, note: note || null };
    onTransfer({ reason: why, note: note || null });
    return reply({ ok: true, transferred: true, action: 'Say nothing more. Our team takes the call now.' });
  }

  function endCall() {
    lane.ending = true;
    onEnd();
    return reply({ ok: true, action: 'Say one short goodbye now, and nothing else.' });
  }

  const TOOLS = {
    identify_problem: identifyProblem,
    identify_car: identifyCar,
    check_area: checkArea,
    get_quote: getQuote,
    find_slots: findSlots,
    book_visit: bookVisit,
    transfer_to_desk: transferToDesk,
    end_call: endCall,
  };

  /** One tool call. Never throws: a failure is a result the model can act on. */
  function run(name, args = {}) {
    lane.lastTool = name;
    const x = c();
    if (!x) return { ok: false, error: 'call_gone' };
    if (lane.transferred && name !== 'end_call') return reply({ ok: false, error: 'transferred', action: 'Say nothing more.' });
    const fn = TOOLS[name];
    if (!fn) return reply({ ok: false, error: 'unknown_tool' });
    try {
      x.updatedAt = Date.now();
      return fn(args && typeof args === 'object' ? args : {});
    } catch (err) {
      log.error(`[lane-tools] ${name} failed: ${err.stack || err}`);
      return reply({ ok: false, error: 'tool_failed', action: 'Say you will connect them to our team, then call transfer_to_desk with reason unsure.' });
    }
  }

  function setLanguage(l) {
    const x = c();
    if (x && LANE_LANGS.includes(l)) x.lang = l;
  }

  /** One finished turn of the caller's words (the conductor sends Gemini's input transcription, or a typed turn). */
  function heard(text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return;
    lane.callerTurns.push(t.slice(0, 400));
    if (lane.callerTurns.length > 8) lane.callerTurns.shift();
  }

  return { declarations: DECLARATIONS, run, setLanguage, heard, lane, language: lang, nextAction: () => nextAction(c()), safetyLine: (l) => safetyLine(l || lang()) };
}

/** Exactly what Gemini is told. `lang` is the language the caller picked in the app. */
function systemInstruction(lang = 'en') {
  const name = { en: 'English', hi: 'Hindi', ta: 'Tamil' }[lang] || 'English';
  // The cascade's own greeting line (phrases.js), so both lanes open the same way.
  const greeting = say(LANE_LANGS.includes(lang) ? lang : 'en', 'greet', { brand: config.brand, cities: 'Bengaluru' });
  return [
    `You are the phone agent of ${config.brand || 'CarFix'}, a doorstep car-repair service in Bengaluru, India. You are on a live phone call.`,
    `When the call connects, say exactly: "${greeting}" and nothing else.`,
    `The caller chose ${name}. Speak only English, Hindi or Tamil: always reply in the language the caller is speaking now. If they speak Tamil written or spoken with English words (Tanglish), reply in Tamil. Each tool result has say_language: use it.`,
    'Use short, plain sentences. Ask one thing at a time. Never list examples in a question. If you did not understand, ask again in other words.',
    'You decide nothing yourself. Never say a price, a time, a date, a booking number, a mechanic name or any promise unless a tool gave it to you in this call. Say numbers exactly as the tool gave them.',
    'The flow: identify_problem for every problem the caller describes; identify_car for the car; check_area for where the car is; then get_quote; then find_slots; offer the times and ask "Shall I book it?"; only when the caller says yes, book_visit with its slot_id. Follow the action in each tool result.',
    'If there is danger (smoke, fire, a crash, brakes failed while driving, someone hurt): call identify_problem at once; it gives you the safety line. Say that line straight away, word for word, in the caller\'s language, then call transfer_to_desk with reason emergency. For a complaint, insurance, flood damage, an engine rebuild or anything the tools say is complex, or when the caller asks for a person, call transfer_to_desk. After transfer_to_desk, say nothing more.',
    'When confirming a booking, say the weekday and date, the booking id and the mechanic name exactly as book_visit gave them.',
    'If the caller speaks a language other than English, Hindi or Tamil, say in English that you can talk in English, Hindi or Tamil. If they still use that language after you have said it twice, or ask for it, call transfer_to_desk with reason language and a note naming the language: someone on the team who speaks it will take the call.',
    `If asked who you are or your name, say only that you are ${config.brand || 'CarFix'}'s assistant, in one short sentence, then continue.`,
    'If what the caller said makes no sense or does not answer your question, say "Sorry, I didn\'t understand that." in their language, then ask your question again in other words. Never repeat the same sentence word for word.',
    'We only work in Bengaluru. Do not discuss anything unrelated to the car repair; bring the caller back politely.',
    'When the caller has nothing more, call end_call, then say one short goodbye.',
  ].join('\n');
}

module.exports = { createLaneTools, systemInstruction, safetyLine, DECLARATIONS, LANE_LANGS, MAX_BOOKINGS, dayOffset };
