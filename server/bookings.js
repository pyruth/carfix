'use strict';

/**
 * The bookings side: customers, mechanics, visit times, bookings, the
 * "not serviceable now" list and reminder calls.
 *
 * The call (the voice engine) and the three screens (customer, service desk,
 * mechanic) all go through these functions. docs/CONTRACT.md lists the ones
 * the voice engine uses. Prices come from catalogue.json and the rules from
 * policy.json; nothing here is decided by the AI.
 *
 * Customers never see garage names: the call says "a mechanic", and the
 * customer's screen shows the mechanic's first name and experience.
 */

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const config = require('./config');
const db = require('./db');
const sync = require('./sync');
const pricing = require('./pricing');
const policy = require('./data/policy.json');
const { slotText, getLanguage } = require('./phrases');
const messages = require('./messages');

const { catalogue } = pricing;
const GARAGES = new Map(catalogue.garages.map((g) => [g.id, g]));
const CITIES = new Map(catalogue.cities.map((c) => [c.id, c]));
const IST_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PARTS = { morning: [9, 11], afternoon: [13, 15], evening: [17] };

/** Tells the screens something changed: { type, id, customerId, mechanicIds }. */
const events = new EventEmitter();
events.setMaxListeners(0);

let conn = null;
// With Supabase, SQLite is only the working copy in memory (server/sync.js fills it on start).
const store = () => conn || (conn = db.open(config.supabaseEnabled ? ':memory:' : config.databaseFile));
/** Tests (and a reset) start from an empty database. */
function useDatabase(file) {
  conn = db.open(file);
  rings.clear();
  holds.clear();
}
/** A row changed: Supabase gets it too, in the background (a no-op without Supabase). */
const changed = (table, key) => sync.changed(store(), table, key);

const now = () => new Date();
let clock = now;
const setClock = (fn) => {
  clock = fn || now;
};

const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/* ---------- rules the owner can change in one place ---------- */

/** A mechanic who can't make it this close to the visit makes the job urgent on the desk. */
const URGENT_WITHIN_MS = 3 * 3600 * 1000;
/** "Customer not here": charge the visit fee or not. The owner's default for the demo: not charged. */
const CHARGE_VISIT_FEE_WHEN_MISSED = false;
/** A final price this far above the top of the spoken range needs the mechanic's reason. */
const PRICE_ABOVE_RANGE = 0.25;
/** How far back a car's history counts. */
const HISTORY_MONTHS = 12;

/* ---------- the desk's settings (kept in the settings table, so they survive a restart) ---------- */

const SETTING_DEFAULTS = { minNoticeMinutes: 90 };
const SETTING_LIMITS = { minNoticeMinutes: [0, 24 * 60] };

/** The desk's settings: { minNoticeMinutes, updatedAt, updatedBy }. */
function getSettings() {
  const row = store().prepare("SELECT data FROM settings WHERE key = 'desk'").get();
  let saved = {};
  try {
    saved = row ? JSON.parse(row.data) : {};
  } catch {
    saved = {};
  }
  return { ...SETTING_DEFAULTS, ...saved };
}

/**
 * The desk changes a setting. It applies at once (the next slot offered uses it)
 * and every screen is told. -> { settings } or { error, status }
 */
function setSettings(changes = {}, by = 'desk') {
  const next = getSettings();
  for (const [key, [min, max]] of Object.entries(SETTING_LIMITS)) {
    if (changes[key] === undefined) continue;
    const n = Number(changes[key]);
    if (!Number.isInteger(n) || n < min || n > max) return fail(`${key} must be a whole number from ${min} to ${max}.`, 400);
    next[key] = n;
  }
  next.updatedAt = Date.now();
  next.updatedBy = clean(by, 120) || 'desk';
  store()
    .prepare('INSERT INTO settings (key, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
    .run('desk', JSON.stringify(next), next.updatedAt);
  changed('settings', 'desk');
  emit({ type: 'settings' });
  emit({ type: 'slots' });
  return { settings: next };
}

const minNoticeMs = () => getSettings().minNoticeMinutes * 60 * 1000;

/* ---------- mechanics ---------- */

// A city with a team: these mechanics cover the whole city, whatever the area,
// and their ids match staff.mechanic_id in Supabase (each signs in to their own
// jobs). `garageId` is where each one works from; `leadHours` is the notice the
// team needs. Other cities keep sample mechanics: two per partner garage.
const CITY_TEAMS = {
  bengaluru: {
    leadHours: 2,
    mechanics: [
      { id: 'm1', firstName: 'Ravi', years: 9, garageId: 'kaveri' },
      { id: 'm2', firstName: 'Manjunath', years: 12, garageId: 'cubbon' },
      { id: 'm3', firstName: 'Kavya', years: 6, garageId: 'silkboard' },
      { id: 'm4', firstName: 'Suresh', years: 8, garageId: 'lalbagh' },
    ],
  },
};

const FIRST_NAMES = {
  bengaluru: ['Ravi', 'Manjunath', 'Suresh', 'Prakash', 'Naveen', 'Kavya', 'Raghu', 'Mahesh', 'Kiran', 'Shankar', 'Lokesh', 'Harish'],
  chennai: ['Murugan', 'Senthil', 'Karthik', 'Saravanan', 'Vignesh', 'Selvi', 'Prabhu', 'Bala', 'Arun', 'Ganesh', 'Dhanush', 'Velu'],
  coimbatore: ['Ramesh', 'Gokul', 'Dinesh', 'Kumar', 'Revathi', 'Sathish', 'Mani', 'Senthil', 'Ashok', 'Karthi', 'Muthu', 'Raja'],
  hyderabad: ['Srinivas', 'Ramesh', 'Venkat', 'Naresh', 'Raju', 'Lakshmi', 'Anil', 'Prasad', 'Kiran', 'Ravi', 'Sai', 'Mahesh'],
  mumbai: ['Sachin', 'Ganesh', 'Santosh', 'Rahul', 'Mangesh', 'Sunita', 'Amol', 'Vikas', 'Nitin', 'Sandeep', 'Ajay', 'Prakash'],
  pune: ['Amol', 'Swapnil', 'Ganesh', 'Prashant', 'Tushar', 'Snehal', 'Rohit', 'Sagar', 'Vishal', 'Mahesh', 'Akshay', 'Nilesh'],
  delhi: ['Rakesh', 'Sunil', 'Deepak', 'Amit', 'Vijay', 'Pooja', 'Manoj', 'Sanjay', 'Rajesh', 'Mukesh', 'Ankit', 'Naresh'],
  kolkata: ['Subhash', 'Debashish', 'Arup', 'Sourav', 'Tapas', 'Rina', 'Ranjit', 'Partha', 'Bapi', 'Amit', 'Sujoy', 'Pranab'],
  ahmedabad: ['Jignesh', 'Hitesh', 'Bharat', 'Mehul', 'Paresh', 'Hetal', 'Kalpesh', 'Nilesh', 'Rakesh', 'Chirag', 'Dhaval', 'Mukesh'],
  kochi: ['Biju', 'Shaji', 'Anoop', 'Vinod', 'Sajeev', 'Divya', 'Manoj', 'Sunil', 'Jijo', 'Rajeev', 'Arun', 'Sanal'],
};

const hashOf = (text) => crypto.createHash('sha256').update(text).digest().readUInt32BE(0);

// Names go round each city's list in order, so they repeat only once a city
// has more mechanics than names. Same ids and names on every start.
const MECHANICS = [];
const namesUsed = new Map();
for (const [city, team] of Object.entries(CITY_TEAMS)) {
  for (const m of team.mechanics) MECHANICS.push({ ...m, city });
}
for (const g of catalogue.garages) {
  if (CITY_TEAMS[g.city]) continue;
  const pool = FIRST_NAMES[g.city] || FIRST_NAMES.bengaluru;
  for (let i = 0; i < policy.mechanicsPerGarage; i++) {
    const n = namesUsed.get(g.city) || 0;
    namesUsed.set(g.city, n + 1);
    MECHANICS.push({
      id: `${g.id}-m${i + 1}`,
      firstName: pool[n % pool.length],
      years: 3 + (hashOf(`${g.id}#${i}`) % 13),
      garageId: g.id,
      city: g.city,
    });
  }
}
const MECHANIC_BY_ID = new Map(MECHANICS.map((m) => [m.id, m]));
const mechanicsAt = (garageId) => MECHANICS.filter((m) => m.garageId === garageId);
const getMechanic = (id) => MECHANIC_BY_ID.get(id) || null;

/* ---------- time: every visit is a two-hour window, in India time ---------- */

const istDate = (at) => new Date(at.getTime() + IST_MS).toISOString().slice(0, 10);
function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const daysFrom = (date, at) => Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${istDate(at)}T00:00:00Z`)) / DAY_MS);
const startsAt = (date, hour) => Date.parse(`${date}T${String(hour).padStart(2, '0')}:00:00+05:30`);
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

/**
 * A visit window in the caller's language: "today, 3 to 5 pm", "நாளை காலை
 * 9 முதல் 11 மணி வரை", or for later days the date: "Tuesday 22 December, 9 to 11 am".
 */
function slotLabel(lang, slot, at = clock()) {
  const offset = daysFrom(slot.date, at);
  if (offset >= 0 && offset <= 2) return slotText(lang, offset, slot.startHour);
  const today = slotText(lang, 0, slot.startHour);
  const todayWord = slotText(lang, 0, 9).split(/[\s,]/)[0];
  const date = new Intl.DateTimeFormat(getLanguage(lang).locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(
    new Date(`${slot.date}T00:00:00Z`),
  );
  return today.replace(todayWord, date);
}

/* ---------- which garages can reach the car ---------- */

/** Garages in the city; those near the area first, then the best rated. */
function nearbyGarages(city, area) {
  const name = String(area?.name || '').toLowerCase();
  const near = (g) => Boolean((area?.zone && g.zones.includes(area.zone)) || (name && g.base && name.includes(g.base.toLowerCase())));
  return catalogue.garages
    .filter((g) => g.city === city)
    .map((g) => ({ g, near: near(g) }))
    .sort((a, b) => b.near - a.near || b.g.rating - a.g.rating)
    .map((x) => x.g);
}

// A job still to do: it counts towards a mechanic's load.
const DONE_WITH = ['cancelled', 'done', 'missed'];

/**
 * Who is already booked in each window: a Set of "mechanicId|date|hour", with
 * `.day` (open jobs per "mechanicId|date") and `.total` (open jobs per mechanic,
 * any day) for sharing new jobs out fairly, and `.noticeMs` (the desk's minimum
 * notice). A window someone else holds (a caller who was just offered it)
 * counts as booked; `holder`'s own holds and the hold `holdId` do not.
 */
function busyWindows(fromDate, toDate, exceptBookingId, { holder = null, holdId = null } = {}) {
  const rows = store()
    .prepare("SELECT id, mechanic_id, slot_date, slot_hour, status FROM bookings WHERE slot_date >= ? AND slot_date <= ? AND status != 'cancelled' AND mechanic_id IS NOT NULL")
    .all(fromDate, toDate)
    .filter((r) => r.id !== exceptBookingId);
  const busy = new Set(rows.map((r) => `${r.mechanic_id}|${r.slot_date}|${r.slot_hour}`));
  busy.day = new Map();
  for (const r of rows) if (!DONE_WITH.includes(r.status)) busy.day.set(`${r.mechanic_id}|${r.slot_date}`, (busy.day.get(`${r.mechanic_id}|${r.slot_date}`) || 0) + 1);
  busy.total = openJobCounts(exceptBookingId);
  for (const hd of liveHolds()) {
    if (hd.date < fromDate || hd.date > toDate || hd.id === holdId || (holder && hd.holder === holder)) continue;
    const key = `${hd.mechanicId}|${hd.date}|${hd.startHour}`;
    if (busy.has(key)) continue;
    busy.add(key);
    busy.day.set(`${hd.mechanicId}|${hd.date}`, (busy.day.get(`${hd.mechanicId}|${hd.date}`) || 0) + 1);
  }
  busy.noticeMs = minNoticeMs();
  return busy;
}

/** Open jobs per mechanic, on any day. */
function openJobCounts(exceptBookingId = null) {
  const counts = new Map();
  const list = store().prepare("SELECT id, mechanic_id FROM bookings WHERE status NOT IN ('cancelled', 'done', 'missed') AND mechanic_id IS NOT NULL").all();
  for (const r of list) if (r.id !== exceptBookingId) counts.set(r.mechanic_id, (counts.get(r.mechanic_id) || 0) + 1);
  return counts;
}

/**
 * The order to try mechanics in. A city team: the one with the fewest open
 * jobs that day, then the fewest open jobs overall, then by id. Elsewhere: the
 * garages near the car first, then the best rated.
 */
function candidates({ city, area, date, busy }) {
  const team = CITY_TEAMS[city];
  if (!team) return nearbyGarages(city, area).flatMap((g) => mechanicsAt(g.id));
  const day = (m) => (busy.day && busy.day.get(`${m.id}|${date}`)) || 0;
  const total = (m) => (busy.total && busy.total.get(m.id)) || 0;
  return MECHANICS.filter((m) => m.city === city).sort((a, b) => day(a) - day(b) || total(a) - total(b) || a.id.localeCompare(b.id));
}

/**
 * Notice a mechanic needs, in ms. A city team (Bengaluru's four) follows the
 * desk's minimum notice setting; a sample garage elsewhere keeps its own lead
 * time if that is longer.
 */
const noticeMsOf = (m, minMs = minNoticeMs()) => (CITY_TEAMS[m.city] ? minMs : Math.max(minMs, GARAGES.get(m.garageId).leadHours * 3600 * 1000));

/** A free mechanic near the car for one window, or null. Tries `preferMechanicId` first. */
function freeMechanic({ city, area, date, startHour, at, busy, preferMechanicId }) {
  const when = startsAt(date, startHour);
  const list = candidates({ city, area, date, busy });
  const preferred = preferMechanicId && getMechanic(preferMechanicId);
  const order = preferred ? [preferred, ...list.filter((m) => m.id !== preferred.id)] : list;
  for (const m of order) {
    const g = GARAGES.get(m.garageId);
    if (!g || g.city !== city || m.city !== city) continue;
    if (when < at.getTime() + noticeMsOf(m, busy.noticeMs ?? minNoticeMs())) continue; // this much notice is needed
    if (busy.has(`${m.id}|${date}|${startHour}`)) continue;
    return m;
  }
  return null;
}

/**
 * The first visit window a mechanic near the car can make. Narrow it with a
 * day (0 today, 1 tomorrow...), a part of the day, a date, or "after" the
 * window just offered. When every garage nearby is full, this simply finds a
 * later day: the caller always hears the earliest time we have.
 *
 *   -> { date, startHour, garageId, mechanicId } or null
 */
function findSlot({ city, area = null, at = clock(), day = null, part = null, date = null, after = null, exceptBookingId = null, holder = null } = {}) {
  if (!pricing.isServed(city)) return null; // only the cities we book in (CARFIX_SERVICE_CITIES)
  const today = istDate(at);
  const busy = busyWindows(today, addDays(today, policy.daysAhead), exceptBookingId, { holder });
  const afterMs = after ? startsAt(after.date, after.startHour) : 0;
  for (let d = 0; d <= policy.daysAhead; d++) {
    if (day !== null && d !== day) continue;
    const dt = addDays(today, d);
    if (date && dt !== date) continue;
    for (const hour of policy.slotStarts) {
      if (part && PARTS[part] && !PARTS[part].includes(hour)) continue;
      if (after && startsAt(dt, hour) <= afterMs) continue;
      const m = freeMechanic({ city, area, date: dt, startHour: hour, at, busy });
      if (m) return { date: dt, startHour: hour, garageId: m.garageId, mechanicId: m.id };
    }
  }
  return null;
}

/** Every window from a date for some days, and whether a mechanic near the car is free. */
function freeWindows({ city, area = null, from = null, days = 7, at = clock(), exceptBookingId = null, preferMechanicId = null, holder = null }) {
  const today = istDate(at);
  const start = isDate(from) && from > today ? from : today;
  const count = Math.max(1, Math.min(policy.daysAhead + 1, Number(days) || 7));
  const last = addDays(today, policy.daysAhead);
  const busy = busyWindows(start, addDays(start, count), exceptBookingId, { holder });
  const out = [];
  for (let d = 0; d < count; d++) {
    const date = addDays(start, d);
    if (date > last) break;
    const windows = policy.slotStarts.map((hour) => ({
      startHour: hour,
      label: slotLabel('en', { date, startHour: hour }, at),
      free: Boolean(freeMechanic({ city, area, date, startHour: hour, at, busy, preferMechanicId })),
    }));
    out.push({ date, windows });
  }
  return out;
}

/**
 * The next `count` free windows, earliest first (today first), each one free
 * of bookings and of anybody's hold. `from`: a date ('YYYY-MM-DD') to start on,
 * or a slot ({ date, startHour }) to start after. `day` and `part` narrow it as
 * in findSlot. -> [{ date, startHour, garageId, mechanicId, label }]
 */
function nextFreeSlots({ city, area = null, count = 3, from = null, day = null, part = null, at = clock(), holder = null, exceptBookingId = null } = {}) {
  if (!pricing.isServed(city)) return [];
  const want = Math.max(1, Math.min(20, Number(count) || 3));
  const today = istDate(at);
  const busy = busyWindows(today, addDays(today, policy.daysAhead), exceptBookingId, { holder });
  const startDate = typeof from === 'string' && isDate(from) && from > today ? from : today;
  const afterMs = from && typeof from === 'object' && isDate(from.date) ? startsAt(from.date, from.startHour) : 0;
  const out = [];
  for (let d = 0; d <= policy.daysAhead && out.length < want; d++) {
    if (day !== null && d !== day) continue;
    const dt = addDays(today, d);
    if (dt < startDate) continue;
    for (const hour of policy.slotStarts) {
      if (out.length >= want) break;
      if (part && PARTS[part] && !PARTS[part].includes(hour)) continue;
      if (afterMs && startsAt(dt, hour) <= afterMs) continue;
      const m = freeMechanic({ city, area, date: dt, startHour: hour, at, busy });
      if (m) out.push({ date: dt, startHour: hour, garageId: m.garageId, mechanicId: m.id, label: slotLabel('en', { date: dt, startHour: hour }, at) });
    }
  }
  return out;
}

/* ---------- holds: a window offered on a call, first come first served ---------- */

// In memory only (one server instance): { id, holder, city, date, startHour, mechanicId, garageId, at, expiresAt }.
const holds = new Map();
const HOLD_TTL_MS = 120_000;
const HOLD_TTL_LIMITS = [5_000, 30 * 60_000];

/** Holds still valid. Expired ones are dropped here (and by the sweep), and the screens told. */
function liveHolds() {
  const nowMs = clock().getTime();
  let dropped = false;
  for (const [id, hd] of holds) {
    if (hd.expiresAt <= nowMs) {
      holds.delete(id);
      dropped = true;
    }
  }
  if (dropped) emit({ type: 'slots' });
  return [...holds.values()];
}

const holdView = (hd) => ({ id: hd.id, date: hd.date, startHour: hd.startHour, mechanicId: hd.mechanicId, expiresAt: hd.expiresAt });

/**
 * Hold a window while it is offered: nobody else is offered or booked into it
 * until it is booked, released or expires. The first caller wins; the second
 * gets the next free window. Holding the same window again just renews it.
 *
 *   { slot: {date, startHour, mechanicId?}, city, area, holder (the callId), ttlMs = 120000 }
 *   -> { hold: { id, date, startHour, mechanicId, expiresAt } }
 *      or { error: 'slot_taken', next } | { error: 'not_served' } | { error: 'bad_slot' } | { error: 'no_holder' }
 */
function holdSlot({ slot, city, area = null, holder, ttlMs = HOLD_TTL_MS, at = clock() } = {}) {
  if (!pricing.isServed(city)) return { error: 'not_served' };
  if (!slot || !isDate(slot.date) || !policy.slotStarts.includes(slot.startHour)) return { error: 'bad_slot' };
  const who = clean(holder, 120);
  if (!who) return { error: 'no_holder' };
  const ttl = Math.max(HOLD_TTL_LIMITS[0], Math.min(HOLD_TTL_LIMITS[1], Number(ttlMs) || HOLD_TTL_MS));
  const expiresAt = at.getTime() + ttl;
  const mine = liveHolds().find((hd) => hd.holder === who && hd.date === slot.date && hd.startHour === slot.startHour);
  if (mine) {
    mine.expiresAt = Math.max(mine.expiresAt, expiresAt);
    return { hold: holdView(mine) };
  }
  const busy = busyWindows(slot.date, slot.date, null, { holder: who });
  const m = freeMechanic({ city, area, date: slot.date, startHour: slot.startHour, at, busy, preferMechanicId: slot.mechanicId });
  if (!m) return { error: 'slot_taken', next: findSlot({ city, area, at, after: slot, holder: who }) || findSlot({ city, area, at, holder: who }) };
  const hd = { id: `hold_${crypto.randomUUID()}`, holder: who, city, date: slot.date, startHour: slot.startHour, mechanicId: m.id, garageId: m.garageId, at: at.getTime(), expiresAt };
  holds.set(hd.id, hd);
  emit({ type: 'slots' });
  return { hold: holdView(hd) };
}

/** Let a held window go (declined, or another time picked). Safe to call twice. */
function releaseHold(holdId) {
  const had = holds.delete(String(holdId || ''));
  if (had) emit({ type: 'slots' });
  return { released: had ? 1 : 0 };
}

/** Every hold a call has: when the call ends or the caller hangs up. Safe to call twice. */
function releaseHoldsFor(holder) {
  let n = 0;
  for (const [id, hd] of holds) {
    if (hd.holder === holder) {
      holds.delete(id);
      n += 1;
    }
  }
  if (n) emit({ type: 'slots' });
  return { released: n };
}

/** Holds right now, for the desk: { id, holder, date, startHour, mechanicId, expiresAt }. */
const activeHolds = () => liveHolds().map((hd) => ({ ...holdView(hd), holder: hd.holder }));

// Expired holds go even when nobody asks, so the screens see the window free again.
setInterval(liveHolds, 5_000).unref();

/* ---------- prices ---------- */

/**
 * The price range said on the call. A visit fee only when the job needs a
 * mechanic to check it first (policy.json), paid at the visit.
 */
function estimate({ codes, segment, city }) {
  const list = (codes || []).filter((c) => pricing.getJob(c));
  if (!list.length) return null;
  const jobs = list.map(pricing.getJob);
  const kind = jobs.some((j) => j.kind === 'inspect') ? 'inspect' : 'fixed';
  const where = jobs.some((j) => j.where === 'workshop') ? 'workshop' : 'doorstep';
  const { low, high } = pricing.estimateRange(list, segment || catalogue.defaultSegment, city);
  return { low, high, kind, where, visitFee: kind === 'inspect' ? policy.visitFee : 0 };
}

/* ---------- customers ---------- */

/** "+91 98450 12345", "098450 12345" -> "9845012345"; null if it is not an Indian mobile number. */
function normalizePhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

const tokenHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const getCustomer = (id) => db.parse(store().prepare('SELECT data FROM customers WHERE id = ?').get(String(id || '')));
const customerByPhone = (phone) => db.parse(store().prepare('SELECT data FROM customers WHERE phone = ?').get(phone));

function saveCustomer(c) {
  c.updatedAt = Date.now();
  store()
    .prepare(
      `INSERT INTO customers (id, phone, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET phone = excluded.phone, data = excluded.data, updated_at = excluded.updated_at`,
    )
    .run(c.id, c.phone, JSON.stringify(c), c.createdAt, c.updatedAt);
  changed('customers', c.id);
  return c;
}

const cityInfo = (id) => (CITIES.has(id) ? { id, name: CITIES.get(id).name.en } : null);

function publicCustomer(c) {
  return c && { id: c.id, phone: c.phone, name: c.name, city: c.city, cityName: c.city ? CITIES.get(c.city)?.name.en || null : null, otherCity: c.otherCity || null, lastArea: c.lastArea };
}

/**
 * Sign up, or sign back in with the same number. No code is sent to the
 * phone yet ("no verification for now"). Without a number the customer
 * still gets an account on this device.
 *
 *   { phone?, name?, city, otherCity? } -> { customer, token, notServed }
 */
function signUp({ phone, name, city, otherCity } = {}) {
  const number = phone ? normalizePhone(phone) : null;
  if (phone && String(phone).trim() && !number) return { error: 'Enter a 10-digit mobile number.', status: 400 };
  // A catalogue city we do not book in yet (CARFIX_SERVICE_CITIES) counts as "another city".
  const served = pricing.isServed(city);
  const other = served ? null : clean(otherCity, 40) || (CITIES.has(city) ? CITIES.get(city).name.en : null);
  if (!served && !other) return { error: 'Pick your city.', status: 400 };

  let c = number ? customerByPhone(number) : null;
  const at = Date.now();
  if (!c) c = { id: `c_${crypto.randomUUID()}`, phone: number, name: null, city: null, otherCity: null, lastArea: null, createdAt: at };
  if (clean(name, 40)) c.name = clean(name, 40);
  c.city = served ? city : null;
  c.otherCity = other;
  saveCustomer(c);

  // One session per device: a second phone with the same number gets its own
  // token, and both see the same customer, bookings and calls.
  const token = crypto.randomBytes(24).toString('base64url');
  store().prepare('INSERT INTO sessions (token_hash, customer_id, created_at) VALUES (?, ?, ?)').run(tokenHash(token), c.id, at);
  changed('sessions', tokenHash(token));

  let notServed = false;
  if (!served) {
    notServed = true;
    addNotServiceable({ source: 'signup', customerId: c.id, phone: c.phone, name: c.name, city: other });
  }
  emit({ type: 'customer', id: c.id, customerId: c.id });
  return { customer: publicCustomer(c), token, notServed };
}

function customerByToken(token) {
  if (!token) return null;
  const row = store().prepare('SELECT customer_id FROM sessions WHERE token_hash = ?').get(tokenHash(token));
  return row ? getCustomer(row.customer_id) : null;
}

/** "Is the car at Anna Nagar again?" next time. */
function rememberArea(customerId, area) {
  const c = getCustomer(customerId);
  if (!c || !area || area.missing) return;
  c.lastArea = { name: area.name, zone: area.zone || null, city: area.city || null };
  if (area.city && pricing.isServed(area.city) && !c.city) c.city = area.city;
  saveCustomer(c);
}

/* ---------- bookings ---------- */

const getBooking = (id) => db.parse(store().prepare('SELECT data FROM bookings WHERE id = ?').get(String(id || '')));

function saveBooking(b, previousMechanicId = null) {
  b.updatedAt = Date.now();
  store()
    .prepare(
      `INSERT INTO bookings (id, customer_id, mechanic_id, slot_date, slot_hour, status, data, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET customer_id = excluded.customer_id, mechanic_id = excluded.mechanic_id, slot_date = excluded.slot_date,
         slot_hour = excluded.slot_hour, status = excluded.status, data = excluded.data, updated_at = excluded.updated_at`,
    )
    .run(b.id, b.customer.id || null, b.mechanicId, b.slot.date, b.slot.startHour, b.status, JSON.stringify(b), b.createdAt, b.updatedAt);
  changed('bookings', b.id);
  emit({ type: 'booking', id: b.id, customerId: b.customer.id || null, mechanicIds: [b.mechanicId, previousMechanicId].filter(Boolean) });
  emit({ type: 'slots' }); // every open calendar looks again
  return b;
}

function newBookingId() {
  const taken = store().prepare('SELECT 1 FROM bookings WHERE id = ?');
  for (let digits = 4; ; digits++) {
    for (let i = 0; i < 20; i++) {
      const id = `CF${crypto.randomInt(10 ** (digits - 1), 10 ** digits)}`;
      if (!taken.get(id)) return id;
    }
  }
}

function log(b, text, by) {
  b.history.push({ at: Date.now(), text, by });
}

/**
 * Book a visit. The window was offered a moment ago, but another caller may
 * have taken it since: then any other free mechanic near the car takes it, and
 * only if nobody is free does this return { error: 'slot_taken', next }.
 *
 *   input: { source, callId?, lang, customer?: {id, name, phone}, problem, summary?, transcript?,
 *            codes, car: {name, segment}, city, area: {name, zone}, slot: {date, startHour, mechanicId?} }
 *   -> { booking } or { error }
 */
function createBooking(input) {
  const at = clock();
  const { city, area, slot } = input;
  if (!pricing.isServed(city)) return { error: 'not_served' };
  if (!slot || !isDate(slot.date) || !policy.slotStarts.includes(slot.startHour)) return { error: 'bad_slot' };
  const est = estimate({ codes: input.codes, segment: input.car?.segment, city });
  if (!est) return { error: 'no_job' };

  // A valid hold for this window books its mechanic; the caller's own hold on it
  // counts too. An expired or missing hold falls back to the re-check below.
  const holder = input.callId ? clean(input.callId, 120) : null;
  const live = liveHolds();
  const matches = (hd) => hd.date === slot.date && hd.startHour === slot.startHour && hd.city === city;
  const hold = (input.holdId && live.find((hd) => hd.id === input.holdId && matches(hd))) || (holder && live.find((hd) => hd.holder === holder && matches(hd))) || null;
  const busy = busyWindows(slot.date, slot.date, null, { holder, holdId: hold ? hold.id : null });
  const m = freeMechanic({ city, area, date: slot.date, startHour: slot.startHour, at, busy, preferMechanicId: hold ? hold.mechanicId : slot.mechanicId });
  if (!m) return { error: 'slot_taken', next: findSlot({ city, area, at, after: slot, holder }) };
  if (hold) holds.delete(hold.id); // booked: the hold has done its job

  const customer = input.customer?.id ? getCustomer(input.customer.id) : null;
  const b = {
    id: newBookingId(),
    status: 'booked',
    source: input.source || 'call',
    callId: input.callId || null,
    lang: input.lang || 'en',
    customer: {
      id: customer?.id || null,
      name: customer?.name || clean(input.customer?.name, 40) || null,
      phone: customer?.phone || normalizePhone(input.customer?.phone) || null,
    },
    problem: clean(input.problem, 400),
    summary: clean(input.summary, 200) || null,
    transcript: (input.transcript || []).slice(-16).map((t) => ({ who: t.who === 'caller' ? 'caller' : 'assistant', text: clean(t.text, 300) })),
    jobs: input.codes.filter((c) => pricing.getJob(c)).map((code) => ({ code, name: pricing.jobName(code, 'en') })),
    kind: est.kind,
    where: est.where,
    car: { name: clean(input.car?.name, 40) || 'Not given', segment: input.car?.segment || catalogue.defaultSegment },
    city,
    area: { name: clean(area?.name, 60) || null, zone: area?.zone || null },
    spot: null,
    estimate: { low: est.low, high: est.high, visitFee: est.visitFee },
    slot: { date: slot.date, startHour: slot.startHour },
    garageId: m.garageId,
    mechanicId: m.id,
    needsDesk: null, // { reason, by, byName, at, urgent } when the mechanic said they can't make it
    notice: null, // { key, vars, at }: the latest in-app message to the customer (server/messages.js)
    missed: null, // { at, by, byName, feeCharged, fee } when the customer was not there
    deskRequest: null, // { at, why, state: 'open' | 'done', doneAt, doneBy } the customer asked the desk to call
    reminder: null,
    finalQuote: null,
    history: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  log(b, input.source === 'app' ? 'Booked in the app' : 'Booked on the call', 'assistant');
  saveBooking(b);
  if (customer && area?.name) rememberArea(customer.id, { ...area, city });
  return { booking: b };
}

/* ---------- what each screen may see ---------- */

const STATUS_TEXT = {
  booked: 'Booked',
  confirmed: 'Confirmed',
  on_the_way: 'Mechanic on the way',
  arrived: 'Mechanic has arrived',
  quoted: 'Final price ready',
  approved: 'Work in progress',
  declined: 'Repair declined',
  done: 'Done',
  cancelled: 'Cancelled',
  missed: 'Missed: nobody was there',
};
const OPEN = ['booked', 'confirmed'];
// A missed visit can be moved to a new time from the app: that rebooks it.
const canChangeTime = (b) => OPEN.includes(b.status) || b.status === 'missed';
const canCancel = (b) => [...OPEN, 'on_the_way'].includes(b.status);

function slotView(b, at = clock()) {
  return {
    date: b.slot.date,
    startHour: b.slot.startHour,
    label: slotLabel('en', b.slot, at),
    startsAt: startsAt(b.slot.date, b.slot.startHour),
  };
}

function mechanicCard(id) {
  const m = getMechanic(id);
  return m && { firstName: m.firstName, years: m.years };
}

/** The customer's in-app message, in the booking's language: { key, text, at, action? }. */
function noticeView(b) {
  const n = b.notice;
  if (!n) return null;
  let text = messages.text(b.lang, n.key, n.vars);
  if (n.key === 'missed') text = `${text} ${messages.text(b.lang, n.vars?.fee ? 'missedFee' : 'missedNoFee', n.vars)}`;
  const action =
    n.key === 'missed' && canChangeTime(b)
      ? { kind: 'rebook', label: messages.text(b.lang, 'pickNewTime') }
      : n.key === 'priceAbove' && b.status === 'quoted' && b.deskRequest?.state !== 'open'
        ? { kind: 'talk', label: messages.text(b.lang, 'talkToDesk') }
        : null;
  return { key: n.key, text, at: n.at, action };
}

function setNotice(b, key, vars = {}) {
  b.notice = { key, vars, at: Date.now() };
}

/** The final price above the spoken range: by how much, and the mechanic's reason. */
function overRangeView(b) {
  const o = b.finalQuote && b.finalQuote.overRange;
  return o ? { top: o.top, total: b.finalQuote.total, pct: o.pct, reason: o.reason } : null;
}

/** The customer's screen: no garage names, the mechanic's first name and experience. */
function customerView(b) {
  return {
    id: b.id,
    status: b.status,
    statusText: STATUS_TEXT[b.status],
    jobs: b.jobs.map((j) => j.name),
    problem: b.problem,
    kind: b.kind,
    where: b.where,
    car: b.car.name,
    city: CITIES.get(b.city)?.name.en || b.city,
    area: b.area.name,
    spot: b.spot,
    estimate: b.estimate,
    slot: slotView(b),
    mechanic: mechanicCard(b.mechanicId),
    finalQuote: b.finalQuote,
    reminder: b.reminder,
    canChangeTime: canChangeTime(b),
    canCancel: canCancel(b),
    notice: noticeView(b),
    overRange: overRangeView(b),
    canTalkToDesk: b.status === 'quoted' && Boolean(overRangeView(b)) && b.deskRequest?.state !== 'open',
    deskRequest: b.deskRequest ? { at: b.deskRequest.at, state: b.deskRequest.state } : null,
    missed: b.missed ? { at: b.missed.at, feeCharged: b.missed.feeCharged, fee: b.missed.fee } : null,
    createdAt: b.createdAt,
  };
}

/** The service desk sees everything, including which garage took the job. */
function deskView(b) {
  const g = GARAGES.get(b.garageId);
  const m = getMechanic(b.mechanicId);
  return {
    ...customerView(b),
    customer: b.customer,
    callId: b.callId,
    lang: b.lang,
    summary: b.summary,
    jobCodes: b.jobs.map((j) => j.code),
    garage: g ? { id: g.id, name: g.name.en, base: g.base || null, rating: g.rating } : null,
    mechanic: m ? { id: m.id, firstName: m.firstName, years: m.years } : null,
    reminderDue: reminderDue(b),
    needsDesk: b.needsDesk ? { ...b.needsDesk, urgent: needsDeskUrgent(b) } : null,
    // Flags for the desk: a late "can't make it", a price far above the range, a
    // customer who asked to talk, a visit the customer missed.
    flags: deskFlags(b),
    missed: b.missed || null,
    deskRequest: b.deskRequest || null,
    carHistory: historyFor(b),
    // Who could take it instead, for the desk's "Assign".
    mechanicChoices: b.needsDesk ? mechanicChoices(b) : undefined,
    history: b.history,
    transcript: b.transcript,
  };
}

/** The city's mechanics for a booking's window: free or not, and how busy. */
function mechanicChoices(b) {
  const busy = busyWindows(b.slot.date, b.slot.date, b.id);
  return MECHANICS.filter((m) => m.city === b.city)
    .map((m) => ({
      id: m.id,
      firstName: m.firstName,
      free: !busy.has(`${m.id}|${b.slot.date}|${b.slot.startHour}`) && m.id !== b.needsDesk?.by,
      jobsThatDay: busy.day.get(`${m.id}|${b.slot.date}`) || 0,
      openJobs: busy.total.get(m.id) || 0,
    }))
    .sort((x, y) => y.free - x.free || x.jobsThatDay - y.jobsThatDay || x.openJobs - y.openJobs || x.id.localeCompare(y.id));
}

/** The mechanic's screen: where to go, who to call, what the caller said. */
function mechanicView(b) {
  const g = GARAGES.get(b.garageId);
  return {
    ...customerView(b),
    customer: { name: b.customer.name, phone: b.customer.phone },
    summary: b.summary,
    transcript: b.transcript,
    garage: g ? g.name.en : null,
    draft: draftItems(b),
    // "This car, last 12 months: brake repair, 3 Oct". Empty for a car with no past jobs.
    carHistory: historyFor(b),
    // The final price needs a reason above this total (the top of the spoken range plus 25%).
    priceReasonAbove: priceLimit(b),
    canMarkNotHere: b.status === 'arrived',
  };
}

/** Still urgent: the mechanic gave it back within 3 hours of the visit, and nobody has it yet. */
const needsDeskUrgent = (b) => Boolean(b.needsDesk && b.needsDesk.urgent && !b.mechanicId);

function deskFlags(b) {
  const flags = [];
  if (b.needsDesk && !['done', 'cancelled', 'missed'].includes(b.status)) flags.push(needsDeskUrgent(b) ? 'urgent_reassign' : 'reassign');
  if (overRangeView(b)) flags.push('price_above_range');
  if (b.deskRequest && b.deskRequest.state === 'open') flags.push('customer_wants_desk');
  if (b.status === 'missed') flags.push('customer_not_here');
  return flags;
}

/* ---------- lists for the screens ---------- */

const rows = (sql, ...args) => store().prepare(sql).all(...args).map(db.parse);

function bookingsForCustomer(customerId) {
  return rows('SELECT data FROM bookings WHERE customer_id = ? ORDER BY created_at DESC LIMIT 50', String(customerId || '')).map(customerView);
}

/** Every open job, plus the last week's finished ones (old finished jobs never crowd out new ones). */
function bookingsForMechanic(mechanicId) {
  const weekAgo = addDays(istDate(clock()), -7);
  return rows(
    "SELECT data FROM bookings WHERE mechanic_id = ? AND status != 'cancelled' AND (status NOT IN ('done', 'missed') OR slot_date >= ?) ORDER BY slot_date, slot_hour LIMIT 300",
    String(mechanicId || ''),
    weekAgo,
  ).map(mechanicView);
}

function allBookings() {
  return rows('SELECT data FROM bookings ORDER BY created_at DESC LIMIT 300').map(deskView);
}

/** The customer's past calls (any device signed in with their number). */
function callsForCustomer(customerId) {
  return rows('SELECT data FROM calls WHERE customer_id = ? ORDER BY created_at DESC LIMIT 30', String(customerId || '')).map((v) => ({
    callId: v.callId,
    kind: v.kind || 'booking',
    status: v.status,
    startedAt: v.startedAt,
    durationSec: v.durationSec ?? null,
    summary: v.summary || v.problem || null,
    language: v.language || null,
    bookingId: (v.booking && v.booking.id) || null,
  }));
}

/** Mechanics to pick from on the mechanic screen: anyone with jobs first. */
function mechanicList(city = null) {
  const counts = new Map(
    store()
      .prepare("SELECT mechanic_id, COUNT(*) AS n FROM bookings WHERE status NOT IN ('cancelled', 'done', 'missed') GROUP BY mechanic_id")
      .all()
      .map((r) => [r.mechanic_id, Number(r.n)]),
  );
  return MECHANICS.filter((m) => !city || m.city === city)
    .map((m) => {
      const g = GARAGES.get(m.garageId);
      return { id: m.id, firstName: m.firstName, years: m.years, garage: g.name.en, base: g.base || null, city: m.city, cityName: CITIES.get(m.city).name.en, openJobs: counts.get(m.id) || 0 };
    })
    .sort((a, b) => b.openJobs - a.openJobs || a.cityName.localeCompare(b.cityName) || a.firstName.localeCompare(b.firstName));
}

/* ---------- changes after booking ---------- */

function fail(error, status = 409) {
  return { error, status };
}

/** The exact spot, shared from the customer's screen after the call. */
function setSpot(id, customerId, raw = {}) {
  const b = getBooking(id);
  if (!b || b.customer.id !== customerId) return fail('Booking not found', 404);
  if (!canCancel(b) && b.status !== 'arrived') return fail('This visit is already under way.');
  const address = clean(raw.address, 200);
  const landmark = clean(raw.landmark, 100);
  // Number(null) is 0, which is a real place (off Africa): only numbers count as a pin.
  const lat = typeof raw.lat === 'number' ? raw.lat : NaN;
  const lng = typeof raw.lng === 'number' ? raw.lng : NaN;
  const hasPin = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  if (!address && !hasPin) return fail('Add the address or share your location.', 400);
  b.spot = { address: address || null, landmark: landmark || null, lat: hasPin ? +lat.toFixed(6) : null, lng: hasPin ? +lng.toFixed(6) : null, via: 'app', at: Date.now() };
  log(b, 'Customer shared the exact spot', 'customer');
  return { booking: saveBooking(b) };
}

/**
 * Move a visit to another window. The same mechanic keeps it if free;
 * otherwise another free mechanic near the car takes it.
 */
function reschedule(id, { date, startHour }, by = 'customer', customerId = null, { holder = null, holdId = null } = {}) {
  const b = getBooking(id);
  if (!b || (by === 'customer' && b.customer.id !== customerId)) return fail('Booking not found', 404);
  if (!canChangeTime(b)) return fail('The time can no longer be changed.');
  const hour = Number(startHour);
  if (!isDate(date) || !policy.slotStarts.includes(hour)) return fail('Pick one of the times shown.', 400);
  const rebooking = b.status === 'missed';
  if (!rebooking && date === b.slot.date && hour === b.slot.startHour) return { booking: b };
  const at = clock();
  // Someone else's hold on that window makes it taken; the mover's own hold does not.
  const live = liveHolds();
  const hold = (holdId && live.find((hd) => hd.id === holdId && hd.date === date && hd.startHour === hour)) || null;
  const busy = busyWindows(date, date, b.id, { holder, holdId: hold ? hold.id : null });
  const m = freeMechanic({ city: b.city, area: b.area, date, startHour: hour, at, busy, preferMechanicId: hold ? hold.mechanicId : b.mechanicId });
  if (!m) return fail('That time was just taken. Pick another.');
  if (hold) holds.delete(hold.id);
  const before = b.mechanicId;
  const was = slotLabel('en', b.slot, at);
  b.slot = { date, startHour: hour };
  b.mechanicId = m.id;
  b.garageId = m.garageId;
  b.needsDesk = null; // a mechanic has it again
  if (b.status === 'confirmed') b.status = 'booked';
  if (rebooking) {
    b.status = 'booked';
    b.reminder = null;
    b.notice = null;
  }
  log(b, `${rebooking ? 'Rebooked after the missed visit' : 'Time changed'} from ${was} to ${slotLabel('en', b.slot, at)}${before !== m.id ? `; ${m.firstName} now takes it` : ''}`, by);
  return { booking: saveBooking(b, before) };
}

function cancel(id, by = 'customer', customerId = null) {
  const b = getBooking(id);
  if (!b || (by === 'customer' && b.customer.id !== customerId)) return fail('Booking not found', 404);
  if (b.status === 'cancelled') return { booking: b };
  if (!canCancel(b)) return fail('This visit is already under way, so it cannot be cancelled here.');
  b.status = 'cancelled';
  log(b, `Cancelled by the ${by}`, by);
  for (const r of rings.values()) if (r.bookingId === b.id && r.state === 'ringing') ringEnded(r.id, 'cancelled');
  return { booking: saveBooking(b) };
}

/** "Keep it" on the reminder call. */
function confirm(id, by = 'customer') {
  const b = getBooking(id);
  if (!b) return fail('Booking not found', 404);
  if (!OPEN.includes(b.status)) return { booking: b };
  b.status = 'confirmed';
  log(b, 'Customer confirmed the visit', by);
  return { booking: saveBooking(b) };
}

/* ---------- the mechanic's side of the visit ---------- */

const MECHANIC_MOVES = {
  on_the_way: ['booked', 'confirmed'],
  arrived: ['booked', 'confirmed', 'on_the_way'],
  done: ['approved', 'declined'],
};
const MOVE_TEXT = { on_the_way: 'is on the way', arrived: 'has arrived', done: 'marked the job done' };

function mechanicStatus(id, mechanicId, status) {
  const b = getBooking(id);
  if (!b || b.mechanicId !== mechanicId) return fail('Job not found', 404);
  if (!MECHANIC_MOVES[status]) return fail('Unknown step', 400);
  if (b.status === status) return { booking: b };
  if (!MECHANIC_MOVES[status].includes(b.status)) return fail(`Not possible now: the job is "${STATUS_TEXT[b.status]}".`);
  b.status = status;
  log(b, `${getMechanic(mechanicId).firstName} ${MOVE_TEXT[status]}`, 'mechanic');
  return { booking: saveBooking(b) };
}

/**
 * "Can't make it": the job leaves this mechanic and waits at the top of the
 * desk's screen. The customer keeps their time unless the desk changes it.
 */
function releaseJob(id, mechanicId, reason = '') {
  const b = getBooking(id);
  if (!b || b.mechanicId !== mechanicId) return fail('Job not found', 404);
  if (!['booked', 'confirmed', 'on_the_way'].includes(b.status)) return fail(`Not possible now: the job is "${STATUS_TEXT[b.status]}". Call the desk.`);
  const m = getMechanic(mechanicId);
  const why = clean(reason, 200) || null;
  b.mechanicId = null;
  if (b.status === 'on_the_way') b.status = 'booked';
  // Close to the visit: urgent at the top of the desk, and the customer is told at once.
  const left = startsAt(b.slot.date, b.slot.startHour) - clock().getTime();
  const urgent = left <= URGENT_WITHIN_MS;
  b.needsDesk = { reason: why, by: mechanicId, byName: m ? m.firstName : null, at: Date.now(), urgent };
  if (urgent) setNotice(b, 'mechanicChanged');
  log(b, `${m ? m.firstName : 'The mechanic'} can't make it${why ? ` (${why})` : ''}; ${urgent ? 'URGENT, the visit is within 3 hours: ' : ''}waiting for the desk to reassign`, 'mechanic');
  return { booking: saveBooking(b, mechanicId) };
}

/** The desk gives a job to a mechanic who is free at its time. */
function assignMechanic(id, mechanicId, by = 'desk') {
  const b = getBooking(id);
  if (!b) return fail('Booking not found', 404);
  if (!OPEN.includes(b.status)) return fail(`Not possible now: the booking is "${STATUS_TEXT[b.status]}".`);
  const m = getMechanic(mechanicId);
  if (!m || m.city !== b.city) return fail('Pick one of the mechanics in this city.', 400);
  if (b.mechanicId === m.id && !b.needsDesk) return { booking: b };
  const busy = busyWindows(b.slot.date, b.slot.date, b.id);
  if (busy.has(`${m.id}|${b.slot.date}|${b.slot.startHour}`)) return fail(`${m.firstName} already has a visit at that time. Pick someone else, or change the time.`);
  const before = b.mechanicId;
  b.mechanicId = m.id;
  b.garageId = m.garageId;
  // The customer was told the mechanic changed: now tell them who is coming.
  if (b.notice && b.notice.key === 'mechanicChanged') setNotice(b, 'mechanicConfirmed', { name: m.firstName });
  b.needsDesk = null;
  log(b, `Desk assigned it to ${m.firstName}`, by);
  return { booking: saveBooking(b, before) };
}

const round50 = (n) => Math.round(n / 50) * 50;

/** A starting point for the final price: the visit fee if any, then parts and labour. */
function draftItems(b) {
  const middle = round50((b.estimate.low + b.estimate.high) / 2);
  const parts = round50(middle * 0.6);
  return [
    ...(b.estimate.visitFee ? [{ label: 'Inspection visit', amount: b.estimate.visitFee }] : []),
    { label: 'Parts', amount: parts },
    { label: 'Labour', amount: middle - parts },
  ];
}

/** The mechanic, on site, sends the real price. Nothing starts until the customer approves it. */
/** The total above which the final price needs a reason: the spoken top (repair plus any visit fee) plus 25%. */
function priceLimit(b) {
  const top = (b.estimate?.high || 0) + (b.estimate?.visitFee || 0);
  return top > 0 ? Math.round(top * (1 + PRICE_ABOVE_RANGE)) : null;
}

/**
 * The mechanic, on site, sends the real price. Nothing starts until the customer
 * approves it. More than 25% above the top of the spoken range needs a reason,
 * which the customer sees with a "Talk to the desk" button; the desk sees it flagged.
 * -> { booking } or { error, status, code: 'reason_needed', limit }
 */
function sendFinalQuote(id, mechanicId, rawItems, rawReason = '') {
  const b = getBooking(id);
  if (!b || b.mechanicId !== mechanicId) return fail('Job not found', 404);
  if (!['arrived', 'quoted', 'declined'].includes(b.status)) {
    return fail(b.status === 'approved' ? 'The customer already approved a price.' : 'Mark that you have arrived first.');
  }
  const items = (Array.isArray(rawItems) ? rawItems : [])
    .slice(0, 8)
    .map((i) => ({ label: clean(i?.label, 40), amount: Math.round(Number(i?.amount)) }))
    .filter((i) => i.label && Number.isFinite(i.amount) && i.amount >= 0 && i.amount <= 500000);
  if (!items.length) return fail('Add at least one line with a price.', 400);
  const total = items.reduce((sum, i) => sum + i.amount, 0);
  const limit = priceLimit(b);
  const reason = clean(rawReason, 300);
  let overRange = null;
  if (limit !== null && total > limit) {
    if (reason.length < 3) {
      return { ...fail(`₹${total.toLocaleString('en-IN')} is more than 25% above the range told on the call. Write the reason for the customer.`, 400), code: 'reason_needed', limit };
    }
    const top = (b.estimate.high || 0) + (b.estimate.visitFee || 0);
    overRange = { top, limit, pct: Math.round(((total - top) / top) * 100), reason };
  }
  b.finalQuote = { items, total, status: 'pending', sentAt: Date.now(), decidedAt: null, overRange };
  b.status = 'quoted';
  if (overRange) setNotice(b, 'priceAbove', { reason });
  else if (b.notice && b.notice.key === 'priceAbove') b.notice = null;
  log(b, `Final price sent: ₹${total.toLocaleString('en-IN')}${overRange ? ` (${overRange.pct}% above the range told; reason: ${reason})` : ''}`, 'mechanic');
  return { booking: saveBooking(b) };
}

/** The customer approves or declines the final price on their screen. */
function decide(id, customerId, decision) {
  const b = getBooking(id);
  if (!b || b.customer.id !== customerId) return fail('Booking not found', 404);
  if (!b.finalQuote || b.status !== 'quoted') return fail('There is no price waiting for you.');
  const approved = decision === 'approve';
  b.finalQuote.status = approved ? 'approved' : 'declined';
  b.finalQuote.decidedAt = Date.now();
  b.status = approved ? 'approved' : 'declined';
  log(b, approved ? 'Customer approved the final price' : 'Customer declined the repair', 'customer');
  return { booking: saveBooking(b) };
}

/**
 * "Customer not here": the mechanic arrived and nobody was there. The booking
 * becomes `missed`, the desk is told (the change event and its flag), and the
 * customer gets a message to pick a new time in the app. The visit fee is
 * charged only if CHARGE_VISIT_FEE_WHEN_MISSED is true (not in the demo).
 */
function customerNotHere(id, mechanicId, note = '') {
  const b = getBooking(id);
  if (!b || b.mechanicId !== mechanicId) return fail('Job not found', 404);
  if (b.status === 'missed') return { booking: b };
  if (b.status !== 'arrived') return fail('Mark that you have arrived first.');
  const m = getMechanic(mechanicId);
  const fee = CHARGE_VISIT_FEE_WHEN_MISSED ? policy.visitFee : 0;
  b.status = 'missed';
  b.missed = { at: Date.now(), by: mechanicId, byName: m ? m.firstName : null, note: clean(note, 200) || null, feeCharged: fee > 0, fee };
  setNotice(b, 'missed', { fee: fee || null });
  log(b, `${m ? m.firstName : 'The mechanic'} arrived but the customer was not there${b.missed.note ? ` (${b.missed.note})` : ''}; ${fee ? `visit fee ₹${fee} due` : 'no visit fee'}`, 'mechanic');
  return { booking: saveBooking(b) };
}

/**
 * The customer pressed "Talk to the desk" (a final price far above the range).
 * The booking shows on the desk as asking for a call; the customer is told.
 */
function requestDesk(id, customerId, why = 'price_above_range') {
  const b = getBooking(id);
  if (!b || b.customer.id !== customerId) return fail('Booking not found', 404);
  if (b.deskRequest && b.deskRequest.state === 'open') return { booking: b };
  b.deskRequest = { at: Date.now(), why: clean(why, 40) || 'price_above_range', state: 'open', doneAt: null, doneBy: null };
  setNotice(b, 'deskWillCall');
  log(b, 'Customer asked the desk to call them about the final price', 'customer');
  return { booking: saveBooking(b) };
}

/** The desk called the customer back: the request leaves the desk's list. */
function resolveDeskRequest(id, by = 'desk') {
  const b = getBooking(id);
  if (!b) return fail('Booking not found', 404);
  if (!b.deskRequest || b.deskRequest.state !== 'open') return { booking: b };
  b.deskRequest = { ...b.deskRequest, state: 'done', doneAt: Date.now(), doneBy: clean(by, 120) || 'desk' };
  log(b, 'Desk called the customer back', 'desk');
  return { booking: saveBooking(b) };
}

/* ---------- each car's history ---------- */

const carKey = (name) => clean(name, 60).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const NO_CAR = ['', 'not given'];
const shortDate = (date) => new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));

/**
 * The past jobs for one of a customer's cars, newest first, from the last
 * `sinceMonths` months (12). Another car has its own history; a car with no
 * name has none. Cancelled and missed visits are not jobs done.
 *   -> [{ bookingId, date, jobs: [name], status, text: 'brake repair, 3 Oct' }]
 */
function carHistory({ customerId, carName, sinceMonths = HISTORY_MONTHS, exceptBookingId = null, at = clock() } = {}) {
  const key = carKey(carName);
  if (!customerId || NO_CAR.includes(key)) return [];
  const today = istDate(at);
  const since = new Date(`${today}T00:00:00Z`);
  since.setUTCMonth(since.getUTCMonth() - Math.max(1, Number(sinceMonths) || HISTORY_MONTHS));
  const sinceDate = since.toISOString().slice(0, 10);
  const nowMs = at.getTime();
  return rows(
    "SELECT data FROM bookings WHERE customer_id = ? AND slot_date >= ? AND status NOT IN ('cancelled', 'missed') ORDER BY slot_date DESC, slot_hour DESC LIMIT 100",
    String(customerId),
    sinceDate,
  )
    .filter((b) => b.id !== exceptBookingId && carKey(b.car?.name) === key)
    .filter((b) => b.status === 'done' || startsAt(b.slot.date, b.slot.startHour) < nowMs)
    .map((b) => {
      const jobs = b.jobs.map((j) => j.name);
      return { bookingId: b.id, date: b.slot.date, jobs, status: b.status, text: `${jobs.join(' + ')}, ${shortDate(b.slot.date)}` };
    });
}

const historyFor = (b) => carHistory({ customerId: b.customer?.id, carName: b.car?.name, exceptBookingId: b.id });

/* ---------- reminder calls ---------- */

// A ring is short-lived, so it lives in memory: { id, bookingId, customerId, at, state }.
const rings = new Map();

function reminderDue(b, at = clock()) {
  if (b.status !== 'booked' || b.reminder) return false; // one automatic reminder per booking
  const left = startsAt(b.slot.date, b.slot.startHour) - at.getTime();
  return left > 0 && left <= policy.reminderHoursBefore * 3600 * 1000;
}

/** Ring the customer's app about one booking (the desk's "Call now", or when a reminder is due). */
function ring(bookingId, by = 'desk') {
  const b = getBooking(bookingId);
  if (!b) return fail('Booking not found', 404);
  if (!b.customer.id) return fail('This customer booked without the app, so there is nothing to ring.');
  if (!OPEN.includes(b.status)) return fail(`Nothing to remind: the booking is "${STATUS_TEXT[b.status]}".`);
  // Already ringing: ring again, for a phone that has just opened the app.
  for (const r of rings.values()) {
    if (r.bookingId === b.id && r.state === 'ringing') {
      emit({ type: 'ring', id: r.id, bookingId: b.id, customerId: b.customer.id, label: slotLabel('en', b.slot) });
      return { ring: r };
    }
  }
  const r = { id: crypto.randomUUID(), bookingId: b.id, customerId: b.customer.id, at: Date.now(), state: 'ringing', by };
  rings.set(r.id, r);
  b.reminder = { state: 'ringing', at: r.at, outcome: null, by };
  log(b, by === 'desk' ? 'Desk started the reminder call' : 'Reminder call started', by);
  saveBooking(b);
  emit({ type: 'ring', id: r.id, bookingId: b.id, customerId: b.customer.id, label: slotLabel('en', b.slot) });
  setTimeout(() => ringEnded(r.id, 'no_answer'), policy.ringSeconds * 1000).unref();
  return { ring: r };
}

/** A reminder ringing for this customer right now, for an app that opens mid-ring. */
function activeRing(customerId) {
  for (const r of rings.values()) {
    if (r.customerId !== customerId || r.state !== 'ringing') continue;
    const b = getBooking(r.bookingId);
    return { type: 'ring', id: r.id, bookingId: r.bookingId, label: b ? slotLabel('en', b.slot) : '' };
  }
  return null;
}

/** The customer answered: returns the booking the call is about. */
function answerRing(ringId, customerId) {
  const r = rings.get(String(ringId || ''));
  if (!r || r.customerId !== customerId || r.state !== 'ringing') return fail('This call has ended.', 404);
  r.state = 'answered';
  const b = getBooking(r.bookingId);
  b.reminder = { ...b.reminder, state: 'answered' };
  saveBooking(b);
  return { booking: b, ring: r };
}

/** Declined, missed, or finished. A missed reminder never changes the booking. */
function ringEnded(ringId, state) {
  const r = rings.get(ringId);
  if (!r || r.state !== 'ringing') return;
  r.state = state;
  const b = getBooking(r.bookingId);
  // A visit cancelled while ringing: stop ringing, and say nothing about "stays booked".
  if (b && b.reminder && !b.reminder.outcome && state !== 'cancelled') {
    b.reminder = { ...b.reminder, state, outcome: 'no_answer' };
    log(b, state === 'declined' ? 'Customer declined the reminder call; the visit stays booked' : 'No answer to the reminder call; the visit stays booked', 'assistant');
    saveBooking(b);
  }
  emit({ type: 'ring_end', id: r.id, bookingId: r.bookingId, customerId: r.customerId });
}

/** What the reminder call ended with: kept, moved, cancelled or none. */
function reminderOutcome(bookingId, outcome) {
  const b = getBooking(bookingId);
  if (!b) return;
  b.reminder = { ...(b.reminder || {}), state: 'done', outcome };
  saveBooking(b);
}

/** Bookings whose reminder is due and whose customer could be rung. */
function dueReminders() {
  return rows("SELECT data FROM bookings WHERE status = 'booked'").filter((b) => b.customer.id && reminderDue(b));
}

/* ---------- not serviceable now ---------- */

function addNotServiceable(entry) {
  const item = {
    id: crypto.randomUUID(),
    source: entry.source || 'call',
    customerId: entry.customerId || null,
    callId: entry.callId || null,
    phone: entry.phone || null,
    name: entry.name || null,
    city: clean(entry.city, 60) || null,
    area: clean(entry.area, 60) || null,
    problem: clean(entry.problem, 200) || null,
    lang: entry.lang || null,
    at: Date.now(),
  };
  const { lastInsertRowid } = store().prepare('INSERT INTO not_serviceable (data, created_at) VALUES (?, ?)').run(JSON.stringify(item), item.at);
  changed('not_serviceable', Number(lastInsertRowid));
  emit({ type: 'not_serviceable' });
  return item;
}

const notServiceableList = () => rows('SELECT data FROM not_serviceable ORDER BY created_at DESC LIMIT 200');

/* ---------- call history for the desk ---------- */

function saveCall(view, customerId = null) {
  if (!view || !view.callId) return;
  store()
    .prepare(
      `INSERT INTO calls (id, customer_id, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data, updated_at = excluded.updated_at`,
    )
    .run(view.callId, customerId, view.status, JSON.stringify(view), view.startedAt || Date.now(), Date.now());
  changed('calls', view.callId);
  emit({ type: 'call', id: view.callId, customerId });
}

const recentCalls = (limit = 200) => rows('SELECT data FROM calls ORDER BY created_at DESC LIMIT ?', limit);

/** A saved call, for when the call is no longer in memory (after a restart). */
function savedCall(id) {
  const row = store().prepare('SELECT data, customer_id FROM calls WHERE id = ?').get(String(id || ''));
  return row ? { view: JSON.parse(row.data), customerId: row.customer_id } : null;
}

/* ---------- events ---------- */

function emit(event) {
  events.emit('change', { ...event, at: Date.now() });
}

module.exports = {
  policy,
  events,
  useDatabase,
  connection: () => store(),
  setClock,
  // the call uses these (see docs/CONTRACT.md)
  estimate,
  holdSlot,
  releaseHold,
  releaseHoldsFor,
  nextFreeSlots,
  activeHolds,
  carHistory,
  dayOffset: (date) => daysFrom(date, clock()),
  findSlot,
  slotLabel,
  createBooking,
  getBooking,
  getCustomer,
  customerByToken,
  rememberArea,
  addNotServiceable,
  confirm,
  reschedule,
  cancel,
  reminderOutcome,
  // the screens
  signUp,
  publicCustomer,
  normalizePhone,
  freeWindows,
  setSpot,
  decide,
  customerView,
  deskView,
  mechanicView,
  bookingsForCustomer,
  bookingsForMechanic,
  allBookings,
  mechanicList,
  getMechanic,
  mechanicStatus,
  sendFinalQuote,
  releaseJob,
  assignMechanic,
  mechanicChoices,
  callsForCustomer,
  CITY_TEAMS,
  ring,
  activeRing,
  answerRing,
  ringEnded,
  dueReminders,
  notServiceableList,
  saveCall,
  recentCalls,
  savedCall,
  cityInfo,
  // the desk's settings, and the edge cases of a visit
  getSettings,
  setSettings,
  customerNotHere,
  requestDesk,
  resolveDeskRequest,
  rules: { URGENT_WITHIN_MS, CHARGE_VISIT_FEE_WHEN_MISSED, PRICE_ABOVE_RANGE, HISTORY_MONTHS, HOLD_TTL_MS, SETTING_DEFAULTS },
};
