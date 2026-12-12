/*
  CarFix service desk: what the team sees.

  Needs a person    calls the assistant handed over, emergencies on top
  Live calls        calls happening right now
  Bookings          upcoming visits first: ring the customer, cancel
  Not serviceable   people from cities we don't serve yet, to message later
  All calls         every call and how it ended

  The server only says "something changed" (server-sent events); the desk
  then fetches /api/desk again. It also refreshes every 10 seconds in case
  the live link drops. Nothing is redrawn unless what it shows has changed.

  Every caller's words go into the page as text (never as HTML).

  Sign-in: the desk account's email and password (staff-session.js). A job a
  mechanic gave back ("can't make it") waits at the top of Bookings until the
  desk assigns it to someone free or rings the customer.
*/

import { staffSession, staffHeaders, staffQuery, staffSignIn, staffSignOut, staffResume, forget } from './staff-session.js';

const TAB_KEY = 'carfix-desk-tab';
const POLL_MS = 10_000;
const DEBOUNCE_MS = 250;

const $ = (id) => document.getElementById(id);
const money = new Intl.NumberFormat('en-IN');
const inr = (n) => `₹${money.format(Math.round(Number(n) || 0))}`;
const priceRange = (low, high) => (low === high ? inr(low) : `${inr(low)} – ${inr(high)}`);
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');

/* ---------- small helpers ---------- */

const storage = {
  get(key) {
    try {
      return localStorage.getItem(key) || '';
    } catch {
      return '';
    }
  },
  set(key, value) {
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch {
      /* private window: fine, it just won't be remembered */
    }
  },
};

/**
 * Build an element. Strings become text nodes, so caller data is never
 * read as HTML. Props: class, text, dataset, and any attribute.
 */
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (key === 'disabled' || key === 'hidden') el[key] = Boolean(value);
      else el.setAttribute(key, value === true ? '' : String(value));
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false || kid === '') continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}

/** Join pieces with a middle dot, skipping empty ones. */
function dots(...parts) {
  const out = [];
  for (const p of parts.flat()) {
    if (p == null || p === false || p === '') continue;
    if (out.length) out.push(' · ');
    out.push(p);
  }
  return out;
}

const sameDay = (a, b) => a.toDateString() === b.toDateString();

function clock(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const time = d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
  return sameDay(d, new Date()) ? time : `${d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}, ${time}`;
}

function dayLabel(ms) {
  if (!ms) return '';
  return new Date(ms).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
}

function duration(sec) {
  if (sec == null || !Number.isFinite(sec)) return '';
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, '0')}s`;
}

function ago(ms) {
  const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (sec < 45) return 'just now';
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min ago`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return min % 60 ? `${hours} h ${min % 60} min ago` : `${hours} h ago`;
  return clock(ms);
}

function waited(ms) {
  const min = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (min < 1) return 'under a minute';
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${min % 60} min`;
}

function since(ms) {
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

/** A time that keeps itself up to date (see tick()). */
const agoEl = (ms, cls = '') => h('time', { class: cls, datetime: new Date(ms).toISOString(), dataset: { ago: ms } }, ago(ms));
const waitEl = (ms) => h('span', { dataset: { wait: ms } }, waited(ms));
const sinceEl = (ms) => h('span', { class: 'tabular', dataset: { since: ms } }, since(ms));

function phoneText(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length === 10 ? `${digits.slice(0, 5)} ${digits.slice(5)}` : String(phone || '');
}

function phoneLink(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  const href = digits.length === 10 ? `tel:+91${digits}` : `tel:${digits}`;
  return h('a', { href, class: 'tel' }, phoneText(phone));
}

/* ---------- plain words ---------- */

const REASON = {
  emergency: 'Emergency',
  complaint: 'Complaint',
  caller_asked: 'Caller asked for a person',
  unsure: 'The assistant could not understand',
  no_coverage: 'No free mechanic for that area',
  turn_limit: 'The call went on too long',
  off_topic: 'Caller kept going off topic',
  frustrated: 'Caller was annoyed with the assistant',
};

const STEP = {
  problem: 'Asking what is wrong',
  car: 'Asking which car',
  area: 'Asking where the car is',
  lastArea: 'Checking the usual address',
  city: 'Asking which city',
  choose: 'Price told, waiting for a yes',
  remind: 'Reminder: keep, change or cancel?',
  remindTime: 'Reminder: asking for a new time',
  remindMove: 'Reminder: offering a new time',
  remindCancel: 'Reminder: checking they want to cancel',
  done: 'Finishing',
  handoff: 'Handed to a person',
};

const SEGMENT = { hatchback: 'Hatchback', sedan: 'Sedan', suv: 'SUV' };
const BY = { assistant: 'Assistant', customer: 'Customer', mechanic: 'Mechanic', desk: 'Desk', auto: 'Assistant' };

const BOOKING_TONE = {
  booked: 'blue',
  confirmed: 'go',
  on_the_way: 'blue',
  arrived: 'blue',
  quoted: 'amber',
  approved: 'go',
  declined: 'stop',
  done: 'dark',
  cancelled: '',
};
const CLOSED = ['done', 'cancelled'];
const CAN_RING = ['booked', 'confirmed'];

/** How a call ended (or where it is), as a chip. */
function callChip(c) {
  if (c.status === 'in_progress') return { tone: 'blue pulse', text: 'On the call' };
  if (c.status === 'handoff') {
    if (c.agentJoinedAt) return { tone: 'go', text: 'Taken by the desk' };
    return c.handoffReason === 'emergency' ? { tone: 'stop solid', text: 'Emergency' } : { tone: 'stop', text: 'Needs a person' };
  }
  if (c.kind === 'reminder') {
    const out = {
      kept: { tone: 'go', text: 'Reminder: kept' },
      moved: { tone: 'blue', text: 'Reminder: time moved' },
      cancelled: { tone: 'stop', text: 'Reminder: cancelled' },
      none: { tone: '', text: 'Reminder: no decision' },
    };
    return out[c.outcome] || { tone: '', text: 'Reminder call' };
  }
  if (c.status === 'booked') return { tone: 'go', text: 'Booked' };
  if (c.status === 'quoted') return { tone: 'amber', text: 'No booking' };
  if (c.status === 'not_served') return { tone: 'amber', text: 'City not served' };
  if (c.status === 'abandoned') return { tone: '', text: 'Hung up' };
  return { tone: '', text: cap(String(c.status || 'Ended').replace(/_/g, ' ')) };
}

const chip = ({ tone, text }) => h('span', { class: `chip ${tone || ''}`.trim() }, text);

function callTitle(c) {
  if (c.kind === 'reminder') return `Reminder call${c.reminderFor ? ` for ${c.reminderFor}` : ''}`;
  if (c.status === 'handoff' && !c.job) return REASON[c.handoffReason] || 'Needs a person';
  if (c.job) return cap(c.job.name);
  return c.status === 'in_progress' ? 'Listening to the caller…' : 'No problem worked out';
}

function callerWords(c) {
  return c.summary || c.problem || '';
}

function whoLine(customer) {
  if (!customer) return '';
  return [customer.name, customer.phone && phoneText(customer.phone)].filter(Boolean).join(' · ');
}

function reminderText(b) {
  const r = b.reminder;
  if (!r) {
    if (b.reminderDue) return { tone: 'amber', text: 'Reminder due', more: 'The visit is coming up and nobody has rung the customer yet.' };
    return { tone: '', text: 'No reminder call yet', more: '' };
  }
  const when = r.at ? clock(r.at) : '';
  const by = r.by === 'desk' ? 'from the desk' : 'automatic';
  const stays = CLOSED.includes(b.status) ? '' : b.status === 'confirmed' ? '; the visit stays confirmed' : '; the visit stays booked';
  if (r.state === 'ringing') return { tone: 'blue pulse', text: "Ringing the customer's app…", more: dots(when, by).join('') };
  if (r.state === 'answered' && !r.outcome) return { tone: 'blue pulse', text: 'Customer picked up: on the reminder call now', more: when };
  const outcome = {
    kept: { tone: 'go', text: 'Customer kept the time' },
    moved: { tone: 'blue', text: 'Customer moved the visit to a new time' },
    cancelled: { tone: 'stop', text: 'Customer cancelled on the reminder call' },
    none: { tone: '', text: `Reminder call ended without a decision${stays ? '; the visit stays as it is' : ''}` },
    no_answer:
      r.state === 'declined'
        ? { tone: 'amber', text: `Customer declined the reminder call${stays}` }
        : { tone: 'amber', text: `No answer to the reminder call${stays}` },
  }[r.outcome];
  return { ...(outcome || { tone: '', text: 'Reminder call made' }), more: dots(when, by).join('') };
}

function languageName(id) {
  const lang = (state.config?.languages || []).find((l) => l.id === id);
  return lang ? lang.name : id || '';
}

/* ---------- state ---------- */

const state = {
  config: null,
  data: null,
  view: null, // lists worked out from data
  tab: null,
  sel: null, // { kind: 'c' | 'b' | 'n', id }
  ui: { busy: {}, errors: {}, notes: {}, confirm: null },
  sig: {},
  detailKey: '',
  es: null,
  esRetry: null,
  poll: null,
  debounce: null,
  inflight: false,
  again: false,
  streamOpen: false,
  wasLive: false,
  fetchFailed: false,
  locked: false,
};

/* ---------- talking to the server ---------- */

async function api(path, body) {
  const headers = { accept: 'application/json', ...staffHeaders() };
  const opts = { headers, cache: 'no-store' };
  if (body !== undefined) {
    opts.method = 'POST';
    headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw Object.assign(new Error("Can't reach the server. Check the connection and try again."), { offline: true });
  }
  let json = {};
  try {
    json = await res.json();
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const message = res.status === 429 ? 'Too many requests. Wait a few seconds and try again.' : json.error || `Something went wrong (${res.status}).`;
    throw Object.assign(new Error(message), { status: res.status, code: json.code });
  }
  return json;
}

async function refresh() {
  if (state.locked) return;
  if (state.inflight) {
    state.again = true;
    return;
  }
  state.inflight = true;
  try {
    const data = await api('/api/desk');
    if (state.locked) return;
    state.data = data;
    state.view = derive(data);
    state.fetchFailed = false;
    render();
  } catch (err) {
    if (state.locked) {
      /* the passcode form is up: nothing to do */
    } else if (err.status === 401 || err.status === 403) {
      signedOut(err);
    } else {
      state.fetchFailed = true;
    }
  } finally {
    state.inflight = false;
    renderLive();
    if (state.again) {
      state.again = false;
      if (!state.locked) soon();
    }
  }
}

/** Something changed: refetch once things go quiet for a moment. */
function soon() {
  clearTimeout(state.debounce);
  state.debounce = setTimeout(refresh, DEBOUNCE_MS);
}

function openStream() {
  closeStream();
  const es = new EventSource(`/api/desk/events?${staffQuery()}`);
  state.es = es;
  es.onopen = () => {
    if (state.es !== es) return;
    state.streamOpen = true;
    state.wasLive = true;
    renderLive();
    soon(); // catch up on anything missed while it was down
  };
  es.onmessage = () => state.es === es && soon();
  es.onerror = () => {
    if (state.es !== es) return;
    state.streamOpen = false;
    renderLive();
    // The browser retries by itself unless the server refused the stream.
    if (es.readyState === EventSource.CLOSED) {
      clearTimeout(state.esRetry);
      state.esRetry = setTimeout(() => state.es === es && openStream(), 5000);
    }
  };
}

function closeStream() {
  clearTimeout(state.esRetry);
  if (state.es) state.es.close();
  state.es = null;
  state.streamOpen = false;
}

function startLive() {
  openStream();
  clearInterval(state.poll);
  state.poll = setInterval(refresh, POLL_MS);
}

function stopLive() {
  closeStream();
  clearInterval(state.poll);
  clearTimeout(state.debounce);
  state.poll = null;
}

/* ---------- sign in ---------- */

/** The server said no: the sign-in ended, or this account is not the desk's. */
function signedOut(err) {
  const mechanic = err.status === 403 || staffSession()?.role === 'mechanic';
  forget();
  lock(mechanic ? 'This is a mechanic account. Mechanics use the mechanic app at /mechanic.' : 'Your sign-in has ended. Sign in again.');
}

function lock(message = '') {
  state.locked = true;
  state.again = false;
  stopLive();
  state.data = null;
  state.view = null;
  state.sig = {};
  state.detailKey = '';
  $('desk').hidden = true;
  $('lock').hidden = false;
  $('lockBtn').hidden = true;
  const error = $('lockError');
  error.textContent = message;
  error.hidden = !message;
  $('pass').value = '';
  $('lockHint').textContent =
    state.config?.staffAuth === 'passcode' ? 'Use desk@carfix.demo and the team passcode as the password.' : 'Use the service desk account the owner gave you.';
  ($('email').value ? $('pass') : $('email')).focus();
  document.title = 'Service desk · CarFix';
  renderLive();
}

function openDesk() {
  state.locked = false;
  $('lock').hidden = true;
  $('desk').hidden = false;
  $('lockBtn').hidden = !staffSession();
  renderLive();
  startLive();
  refresh();
}

$('lockForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const email = $('email').value.trim();
  const password = $('pass').value;
  const error = $('lockError');
  if (!email || !password) return;
  const go = $('lockGo');
  go.disabled = true;
  go.textContent = 'Signing in…';
  error.hidden = true;
  try {
    const session = await staffSignIn(email, password, () => lock('Your sign-in has ended. Sign in again.'));
    if (session.role !== 'desk') {
      await staffSignOut();
      throw new Error('This is a mechanic account. Mechanics use the mechanic app at /mechanic.');
    }
    $('pass').value = '';
    openDesk();
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  } finally {
    go.disabled = false;
    go.textContent = 'Sign in';
  }
});

$('lockBtn').addEventListener('click', async () => {
  await staffSignOut();
  lock('');
});

/* ---------- lists ---------- */

function derive(data) {
  const calls = data.calls || [];
  const bookings = data.bookings || [];
  const callsById = new Map(calls.map((c) => [c.callId, c]));
  const bookingsById = new Map(bookings.map((b) => [b.id, b]));
  const handedAt = (c) => c.endedAt || c.startedAt;

  const needs = calls
    .filter((c) => c.status === 'handoff' && !c.agentJoinedAt)
    .sort((a, b) => (b.handoffReason === 'emergency') - (a.handoffReason === 'emergency') || handedAt(a) - handedAt(b));
  const taken = calls
    .filter((c) => c.status === 'handoff' && c.agentJoinedAt)
    .sort((a, b) => b.agentJoinedAt - a.agentJoinedAt)
    .slice(0, 5);
  const live = calls.filter((c) => c.status === 'in_progress');

  const startsAt = (b) => b.slot?.startsAt || 0;
  // Jobs a mechanic gave back: they wait at the top until the desk assigns them.
  const reassign = bookings.filter((b) => b.needsDesk && !CLOSED.includes(b.status)).sort((a, b) => startsAt(a) - startsAt(b));
  const open = bookings.filter((b) => !CLOSED.includes(b.status) && !b.needsDesk).sort((a, b) => startsAt(a) - startsAt(b));
  const closed = bookings.filter((b) => CLOSED.includes(b.status)).sort((a, b) => startsAt(b) - startsAt(a));

  const ns = (data.notServiceable || []).map((n) => ({ ...n, key: nsKey(n) }));
  const nsByKey = new Map(ns.map((n) => [n.key, n]));

  return { calls, needs, taken, live, reassign, open, closed, ns, callsById, bookingsById, nsByKey };
}

const nsKey = (n) => `${n.source || 'x'}-${n.at || 0}-${n.customerId || n.callId || 'anon'}`;

const TABS = [
  { id: 'needs', label: 'Needs a person' },
  { id: 'live', label: 'Live calls' },
  { id: 'bookings', label: 'Bookings' },
  { id: 'notserv', label: 'Not serviceable now' },
  { id: 'all', label: 'All calls' },
];

function tabCount(id, v) {
  if (id === 'needs') return v.needs.length;
  if (id === 'live') return v.live.length;
  if (id === 'bookings') return v.open.length + v.reassign.length;
  if (id === 'notserv') return v.ns.length;
  return v.calls.length;
}

function pickFirstTab(v) {
  const saved = storage.get(TAB_KEY);
  if (v.needs.length) return 'needs';
  if (v.reassign.length) return 'bookings';
  if (TABS.some((t) => t.id === saved)) return saved;
  if (v.live.length) return 'live';
  return 'bookings';
}

function setTab(id) {
  state.tab = id;
  storage.set(TAB_KEY, id);
  render();
}

/** The tab an item naturally lives in. */
function homeTab(sel) {
  if (!sel || !state.view) return null;
  if (sel.kind === 'b') return 'bookings';
  if (sel.kind === 'n') return 'notserv';
  const c = state.view.callsById.get(sel.id);
  if (!c) return 'all';
  if (c.status === 'handoff') return 'needs';
  if (c.status === 'in_progress') return 'live';
  return 'all';
}

function inTab(tab, sel) {
  if (!sel || !state.view) return false;
  const v = state.view;
  if (sel.kind === 'b') return tab === 'bookings';
  if (sel.kind === 'n') return tab === 'notserv';
  if (tab === 'all') return true;
  if (tab === 'needs') return v.needs.some((c) => c.callId === sel.id) || v.taken.some((c) => c.callId === sel.id);
  if (tab === 'live') return v.live.some((c) => c.callId === sel.id);
  return false;
}

/* ---------- selection (kept in the address, so the back button works) ---------- */

const selKey = (sel = state.sel) => (sel ? `${sel.kind}=${encodeURIComponent(sel.id)}` : '');
const hrefFor = (kind, id) => `#${kind}=${encodeURIComponent(id)}`;

function readHash() {
  const m = /^#([cbn])=(.+)$/.exec(location.hash);
  if (!m) return null;
  try {
    return { kind: m[1], id: decodeURIComponent(m[2]) };
  } catch {
    return null;
  }
}

window.addEventListener('hashchange', () => {
  const sel = readHash();
  state.sel = sel;
  state.ui.confirm = null;
  // A link in the details (e.g. a booking number) may point at another tab.
  if (sel && state.view && !inTab(state.tab, sel)) {
    const home = homeTab(sel);
    if (home) {
      state.tab = home;
      storage.set(TAB_KEY, home);
    }
  }
  render();
  if (sel && window.matchMedia('(max-width: 759px)').matches) $('detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

/* ---------- rendering ---------- */

/** Ignore numbers that tick on their own (a live call's length). */
const sigOf = (value) => JSON.stringify(value, (key, v) => (key === 'durationSec' ? undefined : v));

function changed(part, value) {
  const sig = typeof value === 'string' ? value : sigOf(value);
  if (state.sig[part] === sig) return false;
  state.sig[part] = sig;
  return true;
}

function render() {
  const v = state.view;
  if (!v) return;
  if (!state.tab) state.tab = (state.sel && homeTab(state.sel)) || pickFirstTab(v);
  renderTiles();
  renderTabs();
  renderBanner();
  renderList();
  renderDetail();
  const waiting = v.needs.length;
  document.title = waiting ? `(${waiting}) Needs a person · CarFix desk` : 'Service desk · CarFix';
}

function renderLive() {
  const pill = $('live');
  const locked = !$('lock').hidden;
  const live = !locked && state.streamOpen && !state.fetchFailed;
  const stateName = locked ? 'locked' : live ? 'live' : state.wasLive || state.fetchFailed ? 'reconnecting' : 'connecting';
  const text = { locked: 'Locked', live: 'Live', reconnecting: 'Reconnecting…', connecting: 'Connecting…' }[stateName];
  if (pill.dataset.state !== stateName) pill.dataset.state = stateName;
  if ($('liveText').textContent !== text) $('liveText').textContent = text;
  pill.title = live ? 'Changes show up by themselves.' : locked ? '' : 'Trying to reconnect. The desk still refreshes every 10 seconds.';
}

function renderTiles() {
  const s = state.data.stats || {};
  if (!changed('tiles', [s, state.view.needs.length])) return;
  const n = (x) => (x == null ? '–' : money.format(x));
  const tile = (value, label, { tone = '', tab = null } = {}) => {
    const kids = [h('b', null, value), h('span', null, label)];
    return tab
      ? h('button', { type: 'button', class: `tile ${tone}`.trim(), dataset: { tab } }, kids)
      : h('div', { class: `tile ${tone}`.trim() }, kids);
  };
  $('tiles').replaceChildren(
    tile(n(s.calls), 'Customer calls', { tab: 'all' }),
    tile(n(s.live), 'Live now', { tone: s.live ? 'blue' : '', tab: 'live' }),
    tile(n(s.booked), 'Booked by the assistant', { tone: 'go', tab: 'bookings' }),
    tile(n(s.handoff), 'Handed to a person', { tone: state.view.needs.length ? 'stop' : '', tab: 'needs' }),
    tile(n(s.notServed), 'Not serviceable', { tab: 'notserv' }),
    tile(s.aiResolvedPct == null ? '–' : `${s.aiResolvedPct}%`, 'Sorted by the assistant, no person needed'),
    tile(s.avgCallSec == null ? '–' : duration(s.avgCallSec), 'Average call'),
    tile(n(s.openBookings), 'Open bookings', { tab: 'bookings' }),
    tile(n(s.remindersDue), 'Reminders due', { tone: s.remindersDue ? 'amber' : '', tab: 'bookings' }),
  );
}

function renderTabs() {
  const v = state.view;
  const counts = TABS.map((t) => tabCount(t.id, v));
  if (!changed('tabs', [state.tab, counts])) return;
  $('tabs').replaceChildren(
    ...TABS.map((t, i) =>
      h(
        'button',
        { type: 'button', role: 'tab', class: 'tab', id: `tab-${t.id}`, 'aria-selected': String(t.id === state.tab), 'aria-controls': 'list', dataset: { tab: t.id } },
        t.label,
        h('span', { class: `count${(t.id === 'needs' && counts[i]) || (t.id === 'bookings' && v.reassign.length) ? ' hot' : ''}` }, String(counts[i])),
      ),
    ),
  );
  $('list').setAttribute('aria-labelledby', `tab-${state.tab}`);
}

function renderBanner() {
  const v = state.view;
  const top = v.needs[0];
  const show = Boolean(top) && state.tab !== 'needs';
  const job = !show && state.tab !== 'bookings' ? v.reassign[0] : null;
  if (!changed('banner', show ? [top.callId, v.needs.length, top.handoffReason] : job ? ['job', job.id, v.reassign.length] : 'none')) return;
  const banner = $('banner');
  if (job) {
    const more = v.reassign.length > 1 ? ` (and ${v.reassign.length - 1} more)` : '';
    banner.className = 'banner';
    banner.replaceChildren(
      h('p', { class: 'banner-text' }, h('b', null, `${job.needsDesk.byName || 'A mechanic'} can't make it: assign ${job.id}`), more, ' · ', dots(job.slot?.label, job.area || job.city)),
      h('a', { class: 'btn', href: hrefFor('b', job.id) }, 'Open'),
    );
    banner.hidden = false;
    return;
  }
  if (!show) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  const urgent = top.handoffReason === 'emergency';
  const more = v.needs.length > 1 ? ` (and ${v.needs.length - 1} more)` : '';
  banner.className = `banner${urgent ? ' urgent' : ''}`;
  banner.replaceChildren(
    h(
      'p',
      { class: 'banner-text' },
      h('b', null, urgent ? 'Emergency: a caller needs a person now' : 'A caller needs a person'),
      more,
      ' · ',
      [urgent ? '' : REASON[top.handoffReason], top.customer?.name, callerWords(top) && `“${callerWords(top)}”`].filter(Boolean).join(' · '),
    ),
    h('a', { class: 'btn', href: hrefFor('c', top.callId) }, 'Open'),
  );
  banner.hidden = false;
}

function rowLink(kind, id, cls, ...kids) {
  const selected = selKey() === selKey({ kind, id });
  return h('a', { class: `row ${cls}${selected ? ' selected' : ''}`.trim(), href: hrefFor(kind, id), 'aria-current': selected ? 'true' : null }, ...kids);
}

function empty(title, text) {
  return h('div', { class: 'empty' }, h('b', null, title), text);
}

function renderList() {
  const v = state.view;
  const tab = state.tab;
  const items = {
    needs: [v.needs, v.taken],
    live: v.live,
    bookings: [v.reassign, v.open, v.closed],
    notserv: v.ns,
    all: v.calls,
  }[tab];
  if (!changed('list', [tab, selKey(), items])) return;

  let rows = [];
  if (tab === 'needs') {
    rows = v.needs.length
      ? v.needs.map(needsRow)
      : [empty('Nobody is waiting for a person', 'The assistant is handling every call. Calls it hands over show up here, emergencies first.')];
    if (v.taken.length) rows.push(h('p', { class: 'list-head' }, 'Taken by the desk'), ...v.taken.map(callRow));
  } else if (tab === 'live') {
    rows = v.live.length ? v.live.map(liveRow) : [empty('No calls right now', 'Calls show up here the moment they start.')];
  } else if (tab === 'bookings') {
    if (!v.open.length && !v.closed.length && !v.reassign.length) rows = [empty('No bookings yet', 'Bookings made on a call or in the app show up here.')];
    else {
      if (v.reassign.length) rows.push(h('p', { class: 'list-head' }, 'Needs reassigning'), ...v.reassign.map(bookingRow));
      rows.push(h('p', { class: 'list-head' }, 'Coming up'));
      rows.push(...(v.open.length ? v.open.map(bookingRow) : [empty('Nothing coming up', 'Every booking is done or cancelled.')]));
      if (v.closed.length) rows.push(h('p', { class: 'list-head' }, 'Done and cancelled'), ...v.closed.map(bookingRow));
    }
  } else if (tab === 'notserv') {
    rows = v.ns.length
      ? v.ns.map(nsRow)
      : [empty('Nobody from outside our cities yet', 'When someone calls or signs up from a city we do not serve, they show up here, so the team can message them when it opens.')];
  } else {
    rows = v.calls.length ? v.calls.map(callRow) : [empty('No calls yet', 'Every call shows up here with how it ended.')];
  }
  $('list').replaceChildren(...rows);
}

function needsRow(c) {
  const urgent = c.handoffReason === 'emergency';
  const handed = c.endedAt || c.startedAt;
  return rowLink(
    'c',
    c.callId,
    urgent ? 'needs emergency' : 'needs',
    h(
      'div',
      { class: 'row-top' },
      chip(urgent ? { tone: 'stop solid', text: 'Emergency' } : { tone: 'stop', text: REASON[c.handoffReason] || 'Needs a person' }),
      h('span', { class: 'row-meta' }, dots(c.language, h('span', null, 'waiting ', waitEl(handed)))),
    ),
    h('p', { class: 'row-quote' }, callerWords(c) ? `“${callerWords(c)}”` : 'Nothing said yet'),
    h('p', { class: 'row-sub' }, dots(whoLine(c.customer) || 'Caller not signed in', c.car?.name, c.area?.name)),
  );
}

function liveRow(c) {
  const last = c.transcript?.length ? c.transcript[c.transcript.length - 1] : null;
  const who = last ? (last.who === 'caller' ? (c.kind === 'reminder' ? 'Customer' : 'Caller') : 'Assistant') : '';
  return rowLink(
    'c',
    c.callId,
    'live',
    h(
      'div',
      { class: 'row-top' },
      chip({ tone: 'blue pulse', text: c.kind === 'reminder' ? 'Reminder call' : 'On the call' }),
      h('span', { class: 'row-meta' }, dots(c.language, sinceEl(c.startedAt))),
    ),
    h('p', { class: 'row-main' }, STEP[c.step] || cap(c.step)),
    last ? h('p', { class: 'row-sub' }, `${who}: “${last.text}”`) : null,
    h('p', { class: 'row-sub' }, dots(whoLine(c.customer), c.job && cap(c.job.name), c.car?.name, c.area?.name)),
  );
}

function bookingRow(b) {
  const closed = CLOSED.includes(b.status);
  return rowLink(
    'b',
    b.id,
    closed ? 'closed' : '',
    h(
      'div',
      { class: 'row-top' },
      h('span', { class: 'bk-id' }, b.id),
      chip({ tone: BOOKING_TONE[b.status] || '', text: b.statusText || cap(b.status) }),
      b.needsDesk && !closed ? chip({ tone: 'stop', text: 'Needs a mechanic' }) : null,
      b.reminderDue ? chip({ tone: 'amber', text: 'Reminder due' }) : null,
      b.reminder?.state === 'ringing' ? chip({ tone: 'blue pulse', text: 'Ringing' }) : null,
      h('span', { class: 'row-meta' }, dayLabel(b.slot?.startsAt)),
    ),
    h('p', { class: 'row-main' }, dots(b.slot?.label, b.area || b.city)),
    h(
      'p',
      { class: 'row-sub' },
      dots(b.customer?.name || (b.customer?.phone ? phoneText(b.customer.phone) : 'No name'), (b.jobs || []).join(', '), b.car),
    ),
    !b.spot && !closed ? h('p', { class: 'row-sub' }, chip({ tone: 'amber', text: 'No exact spot yet' })) : null,
  );
}

function nsRow(n) {
  return rowLink(
    'n',
    n.key,
    '',
    h(
      'div',
      { class: 'row-top' },
      h('span', { class: 'row-main' }, n.city || 'City not given'),
      chip({ tone: n.source === 'call' ? 'blue' : '', text: n.source === 'call' ? 'Call' : 'Sign-up' }),
      h('span', { class: 'row-meta' }, agoEl(n.at)),
    ),
    n.problem ? h('p', { class: 'row-quote' }, `“${n.problem}”`) : null,
    h('p', { class: 'row-sub' }, dots(n.name || 'No name', n.phone ? phoneText(n.phone) : 'No number', n.area)),
  );
}

function callRow(c) {
  return rowLink(
    'c',
    c.callId,
    c.status === 'in_progress' ? 'live' : c.status === 'handoff' && !c.agentJoinedAt ? (c.handoffReason === 'emergency' ? 'needs emergency' : 'needs') : '',
    h('div', { class: 'row-top' }, chip(callChip(c)), h('span', { class: 'row-meta' }, clock(c.startedAt))),
    h('p', { class: 'row-main' }, c.kind !== 'reminder' && callerWords(c) ? `“${callerWords(c)}”` : callTitle(c)),
    h(
      'p',
      { class: 'row-sub' },
      dots(whoLine(c.customer), c.language, c.job && cap(c.job.name), c.car?.name, c.area?.name, c.kind === 'reminder' ? '' : c.booking?.id),
    ),
  );
}

/* ---------- details ---------- */

function selectedItem() {
  const sel = state.sel;
  const v = state.view;
  if (!sel || !v) return null;
  if (sel.kind === 'c') return v.callsById.get(sel.id) || null;
  if (sel.kind === 'b') return v.bookingsById.get(sel.id) || null;
  return v.nsByKey.get(sel.id) || null;
}

function uiFor(id) {
  const pick = (map) => Object.fromEntries(Object.entries(map).filter(([k]) => k.endsWith(`:${id}`)));
  return { busy: pick(state.ui.busy), errors: pick(state.ui.errors), notes: pick(state.ui.notes), confirm: state.ui.confirm === id };
}

function renderDetail() {
  const pane = $('detail');
  const item = selectedItem();
  const key = selKey();
  const v = state.view;
  // Things a detail links to, so the link appears when the other item arrives.
  const links =
    item && state.sel.kind === 'b'
      ? Boolean(item.callId && v.callsById.has(item.callId))
      : item && state.sel.kind === 'c'
        ? [item.booking?.id, item.reminderFor].map((id) => Boolean(id && v.bookingsById.has(id)))
        : item && state.sel.kind === 'n'
          ? Boolean(item.callId && v.callsById.has(item.callId))
          : null;
  const id = state.sel?.id || '';
  if (!changed('detail', [key, item, links, uiFor(id)])) return;

  const sameItem = key === state.detailKey;
  const oldBox = pane.querySelector('.transcript');
  const paneTop = pane.scrollTop;
  const boxTop = oldBox ? oldBox.scrollTop : 0;
  const boxAtBottom = oldBox ? oldBox.scrollHeight - oldBox.scrollTop - oldBox.clientHeight < 24 : false;

  let content;
  if (!state.sel) {
    content = h(
      'div',
      { class: 'empty-detail' },
      h('p', { class: 'empty-title' }, 'Nothing picked yet'),
      h('p', { class: 'muted' }, 'Pick a call or a booking on the left to see everything about it.'),
    );
  } else if (!item) {
    content = h(
      'div',
      { class: 'empty-detail' },
      h('p', { class: 'empty-title' }, 'Not on the list any more'),
      h('p', { class: 'muted' }, 'This item is no longer on the desk. Pick another one on the left.'),
    );
  } else if (state.sel.kind === 'c') content = callDetail(item);
  else if (state.sel.kind === 'b') content = bookingDetail(item);
  else content = nsDetail(item);

  pane.replaceChildren(content);
  state.detailKey = key;

  const box = pane.querySelector('.transcript');
  if (sameItem) {
    pane.scrollTop = paneTop;
    if (box) box.scrollTop = boxAtBottom ? box.scrollHeight : boxTop;
  } else {
    pane.scrollTop = 0;
    // A live call reads from the latest line; a finished one from the start.
    if (box && item && item.status === 'in_progress') box.scrollTop = box.scrollHeight;
  }
}

function fact(label, value, wide = false) {
  return h('div', { class: `fact${wide ? ' wide' : ''}` }, h('dt', null, label), h('dd', null, value));
}

const none = (text) => h('span', { class: 'none' }, text);
const line = (...kids) => h('span', { class: 'line' }, ...kids);
const small = (...kids) => h('span', { class: 'small' }, ...kids);

function section(title, ...kids) {
  return h('section', { class: 'd-section' }, h('h3', null, title), ...kids);
}

function transcriptBox(list, isReminder) {
  const items = list || [];
  return h(
    'div',
    { class: 'transcript' },
    items.length
      ? items.map((t) =>
          h(
            'div',
            { class: `bubble ${t.who === 'caller' ? 'caller' : 'assistant'}` },
            h('span', { class: 'who' }, t.who === 'caller' ? (isReminder ? 'Customer' : 'Caller') : 'Assistant'),
            t.text,
          ),
        )
      : h('p', { class: 'transcript-empty' }, 'Nothing said yet.'),
  );
}

function actionError(key) {
  const message = state.ui.errors[key];
  return message ? h('p', { class: 'action-error', role: 'alert' }, message) : null;
}

function customerFact(customer) {
  const name = customer?.name;
  const phone = customer?.phone;
  return fact(
    'Customer',
    name || phone
      ? [line(name || none('No name given')), phone ? line(phoneLink(phone)) : small('No phone number')]
      : none('Not signed in, no number'),
  );
}

function callDetail(c) {
  const v = state.view;
  const st = callChip(c);
  const isLive = c.status === 'in_progress';
  const isReminder = c.kind === 'reminder';
  const langs = [c.language, ...(c.languagesHeard || []).filter((l) => l !== c.language)];

  const head = h(
    'header',
    { class: 'd-head' },
    h(
      'div',
      null,
      h('p', { class: 'd-kicker' }, isReminder ? 'Reminder call' : 'Call'),
      h('h2', null, callTitle(c)),
      h(
        'p',
        { class: 'd-sub' },
        dots(
          `Started ${clock(c.startedAt)}`,
          isLive ? h('span', null, 'on the call for ', sinceEl(c.startedAt)) : duration(c.durationSec) && `lasted ${duration(c.durationSec)}`,
          langs.join(', '),
        ),
      ),
    ),
    h('div', { class: 'd-chips' }, chip(st), isLive ? h('span', { class: 'chip' }, STEP[c.step] || cap(c.step)) : null),
  );

  const body = [];

  if (c.status === 'handoff') body.push(handoffBox(c));

  const facts = [];
  const words = callerWords(c);
  facts.push(
    fact(
      isReminder ? 'The booking was for' : 'What the caller said',
      [
        c.problem ? line(h('span', { class: 'quote' }, `“${c.problem}”`)) : line(none(isLive ? 'Waiting for the caller…' : 'Nothing said')),
        c.summary && c.summary !== c.problem ? small(`In short: ${c.summary}`) : null,
      ],
      true,
    ),
  );
  facts.push(customerFact(c.customer));
  facts.push(
    fact(
      'Job',
      c.job
        ? [
            line(cap(c.job.name)),
            small(dots(c.job.kind === 'inspect' ? 'Needs a look first' : 'Fixed-price job', c.job.where === 'workshop' ? 'Pickup and drop to a garage' : 'At the doorstep')),
            h('span', { class: 'codes' }, (c.job.codes || [c.job.code]).join(' + ')),
          ]
        : none(isLive ? 'Not worked out yet' : words ? 'Not worked out' : 'None'),
    ),
  );
  facts.push(
    fact(
      'Car',
      c.car ? [line(c.car.name), small(dots(SEGMENT[c.car.segment], c.car.known ? '' : 'not in our car list'))] : none(isLive ? 'Not asked yet' : 'Not given'),
    ),
  );
  facts.push(
    fact(
      'Area',
      c.area ? [line(c.area.name), small(dots(c.area.city || 'City not known', c.area.known ? '' : 'not in our area list'))] : none(isLive ? 'Not asked yet' : 'Not given'),
    ),
  );
  if (c.offer) {
    const o = c.offer;
    facts.push(
      fact('Price told to the caller', [
        line(h('span', { class: 'big' }, priceRange(o.low, o.high))),
        small(dots(o.kind === 'inspect' ? 'Repair estimate after a look' : 'Usual price for this car', o.visitFee ? `${inr(o.visitFee)} visit fee` : '')),
        o.slot ? small(`Visit offered: ${o.slot}`) : null,
      ]),
    );
  }
  if (c.booking) {
    const known = v.bookingsById.has(c.booking.id);
    facts.push(
      fact('Booking', [
        line(known ? h('a', { href: hrefFor('b', c.booking.id) }, c.booking.id) : c.booking.id),
        small(dots(c.booking.slot, c.booking.mechanic && `Mechanic ${c.booking.mechanic}`)),
      ]),
    );
  } else if (!isReminder && !isLive) {
    facts.push(fact('Booking', none('No booking')));
  }
  if (isReminder && c.reminderFor) {
    const known = v.bookingsById.has(c.reminderFor);
    facts.push(
      fact('About booking', [line(known ? h('a', { href: hrefFor('b', c.reminderFor) }, c.reminderFor) : c.reminderFor), c.outcome ? small(callChip(c).text) : null]),
    );
  }
  facts.push(
    fact('Understood by', [
      line(c.brain === 'claude' ? 'Claude' : 'Built-in rules'),
      small(dots(c.speech === 'sarvam' ? 'Sarvam voice' : 'Browser voice', c.claudeMs ? `${(c.claudeMs / 1000).toFixed(1)}s a reply` : '')),
    ]),
  );
  body.push(h('dl', { class: 'facts' }, facts));

  body.push(section(`Conversation${c.transcript?.length ? ` (${c.transcript.length})` : ''}`, transcriptBox(c.transcript, isReminder)));

  return h('article', null, head, h('div', { class: 'd-body' }, body));
}

function handoffBox(c) {
  const urgent = c.handoffReason === 'emergency';
  const reason = REASON[c.handoffReason] || 'Needs a person';
  const handed = c.endedAt || c.startedAt;
  const phone = c.customer?.phone;
  if (c.agentJoinedAt) {
    return h(
      'div',
      { class: 'handoff taken' },
      h('h3', null, `Taken by the desk at ${clock(c.agentJoinedAt)}`),
      h('p', { class: 'note' }, `Why it came to the desk: ${reason}.`),
      c.handoffNote ? h('p', { class: 'note' }, c.handoffNote) : null,
      h(
        'p',
        { class: 'note' },
        phone ? ['Ring the customer back on ', phoneLink(phone), '.'] : 'There is no phone number on this call, so the team cannot ring back from here.',
      ),
    );
  }
  const busyKey = `take:${c.callId}`;
  return h(
    'div',
    { class: `handoff${urgent ? ' urgent' : ''}` },
    h('h3', null, urgent ? 'Emergency: needs a person now' : `Needs a person: ${reason}`),
    c.handoffNote ? h('p', { class: 'note' }, c.handoffNote) : null,
    h('p', { class: 'who' }, `Note written by ${c.understoodBy === 'claude' ? 'Claude' : 'the built-in rules'}, so the customer does not have to repeat themselves.`),
    h(
      'div',
      { class: 'actions' },
      h(
        'button',
        { type: 'button', class: `btn ${urgent ? 'urgent' : 'primary'}`, dataset: { act: 'take', id: c.callId }, disabled: state.ui.busy[busyKey] },
        state.ui.busy[busyKey] ? 'Taking…' : 'Take this call',
      ),
      h(
        'span',
        { class: 'hint' },
        'Waiting for ',
        waitEl(handed),
        '. ',
        phone ? ['Take it, then ring the customer back on ', phoneText(phone), '.'] : 'Take it so the team knows someone has it.',
      ),
    ),
    actionError(busyKey),
  );
}

function bookingDetail(b) {
  const v = state.view;
  const head = h(
    'header',
    { class: 'd-head' },
    h(
      'div',
      null,
      h('p', { class: 'd-kicker' }, 'Booking'),
      h('h2', { class: 'id' }, b.id),
      h('p', { class: 'd-sub' }, dots(b.slot?.label, dayLabel(b.slot?.startsAt), `booked ${clock(b.createdAt)}`)),
    ),
    h(
      'div',
      { class: 'd-chips' },
      chip({ tone: BOOKING_TONE[b.status] || '', text: b.statusText || cap(b.status) }),
      b.reminderDue ? chip({ tone: 'amber', text: 'Reminder due' }) : null,
    ),
  );

  const body = [];
  if (b.needsDesk && !CLOSED.includes(b.status)) body.push(reassignPanel(b));
  if (CAN_RING.includes(b.status) || b.canCancel || b.reminder) body.push(actionsPanel(b));

  const spot = b.spot;
  const hasPin = spot && Number.isFinite(spot.lat) && Number.isFinite(spot.lng);
  const facts = [
    fact('When', [line(b.slot?.label || none('No time set')), small(dayLabel(b.slot?.startsAt))]),
    fact('Where', [
      line(dots(b.area, b.city)),
      spot
        ? [
            spot.address ? small(spot.address) : null,
            spot.landmark ? small(`Landmark: ${spot.landmark}`) : null,
            hasPin
              ? h(
                  'a',
                  { class: 'maps', href: `https://www.google.com/maps/search/?api=1&query=${spot.lat},${spot.lng}`, target: '_blank', rel: 'noopener' },
                  'Open in Maps ↗',
                )
              : null,
          ]
        : small(chip({ tone: 'amber', text: 'No exact spot yet' }), ' The customer has not added the exact spot in the app.'),
    ]),
    customerFact(b.customer),
    fact('Car', b.car ? line(b.car) : none('Not given')),
    fact('Job', [
      ...(b.jobs || []).map((j) => line(cap(j))),
      small(dots(b.kind === 'inspect' ? 'Needs a look first' : 'Fixed-price job', b.where === 'workshop' ? 'Pickup and drop to a garage' : 'At the doorstep')),
      b.jobCodes?.length ? h('span', { class: 'codes' }, b.jobCodes.join(' + ')) : null,
    ]),
    fact('Price range', b.estimate
      ? [
          line(h('span', { class: 'big' }, priceRange(b.estimate.low, b.estimate.high))),
          small(dots(b.kind === 'inspect' ? 'Repair estimate after a look' : 'Usual price for this car', b.estimate.visitFee ? `${inr(b.estimate.visitFee)} visit fee` : 'No visit fee')),
        ]
      : none('Not given')),
    fact("In the caller's words", [
      b.problem ? line(h('span', { class: 'quote' }, `“${b.problem}”`)) : line(none('Nothing saved')),
      b.summary && b.summary !== b.problem ? small(`In short: ${b.summary}`) : null,
      b.lang && b.lang !== 'en' ? small(`Spoke ${languageName(b.lang)}`) : null,
    ], true),
    fact('Partner garage (team only)', b.garage
      ? [line(b.garage.name), small(dots(b.garage.base, b.garage.rating ? `★ ${b.garage.rating}` : '')), small('Customers never see the garage name.')]
      : none('Not assigned')),
    fact('Mechanic', b.mechanic ? [line(b.mechanic.firstName), small(b.mechanic.years ? `${b.mechanic.years} years' experience` : '')] : none('Not assigned')),
  ];
  body.push(h('dl', { class: 'facts' }, facts));

  if (b.finalQuote) body.push(finalPrice(b.finalQuote));

  if (b.history?.length) {
    body.push(
      section(
        'What happened',
        h(
          'ol',
          { class: 'timeline' },
          b.history.map((e) =>
            h('li', null, h('time', { datetime: new Date(e.at).toISOString() }, clock(e.at)), h('span', { class: 't-text' }, e.text, h('span', { class: 'by' }, BY[e.by] || cap(e.by)))),
          ),
        ),
      ),
    );
  }

  if (b.transcript?.length) {
    const callKnown = b.callId && v.callsById.has(b.callId);
    const title = h('h3', null, 'The call', callKnown ? h('a', { class: 'section-link', href: hrefFor('c', b.callId) }, 'Open the call') : null);
    body.push(h('section', { class: 'd-section' }, title, transcriptBox(b.transcript, false)));
  }

  return h('article', null, head, h('div', { class: 'd-body' }, body));
}

/** "Ravi can't make it": give the job to a mechanic who is free then, or ring the customer below. */
function reassignPanel(b) {
  const nd = b.needsDesk;
  const key = `assign:${b.id}`;
  const busy = state.ui.busy[key];
  const choices = b.mechanicChoices || [];
  return h(
    'section',
    { class: 'panel reassign', 'aria-label': 'Needs reassigning' },
    h('p', { class: 'reminder-line' }, chip({ tone: 'stop', text: `${nd.byName || 'The mechanic'} can't make it` }), h('span', { class: 'muted' }, agoEl(nd.at))),
    nd.reason ? h('p', null, h('span', { class: 'quote' }, `“${nd.reason}”`)) : null,
    h('p', { class: 'muted' }, `The customer keeps ${b.slot?.label || 'their time'}. Give it to someone free then, or ring the customer to change the time.`),
    choices.length
      ? h(
          'ul',
          { class: 'choices' },
          choices.map((m) =>
            h(
              'li',
              { class: 'choice' },
              h('b', null, m.firstName),
              h('span', { class: 'muted' }, m.free ? dots(`${m.jobsThatDay} that day`, `${m.openJobs} open`) : m.id === nd.by ? 'Gave it back' : 'Busy then'),
              h('button', { type: 'button', class: 'btn primary', dataset: { act: 'assign', id: b.id, mech: m.id }, disabled: busy || !m.free }, busy === m.id ? 'Assigning…' : `Assign to ${m.firstName}`),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'No mechanics in this city.'),
    choices.length && !choices.some((m) => m.free) ? h('p', { class: 'action-note' }, 'Nobody is free at that time. Ring the customer to change the time.') : null,
    actionError(key),
  );
}

function actionsPanel(b) {
  const r = reminderText(b);
  const ringKey = `ring:${b.id}`;
  const cancelKey = `cancel:${b.id}`;
  const canRing = CAN_RING.includes(b.status);
  const ringing = b.reminder?.state === 'ringing' || (b.reminder?.state === 'answered' && !b.reminder.outcome);
  const note = state.ui.notes[ringKey];
  const noteShows = note && b.reminder?.state === 'ringing' && b.reminder.at === note.at;

  const kids = [h('p', { class: 'reminder-line' }, chip({ tone: r.tone, text: r.text }), r.more ? h('span', { class: 'muted' }, r.more) : null)];
  if (b.reminderDue && !b.reminder) kids.push(h('p', { class: 'muted' }, 'The visit is coming up and nobody has rung the customer yet.'));

  if (canRing) {
    const noApp = !b.customer?.id;
    kids.push(
      h(
        'div',
        { class: 'actions' },
        h(
          'button',
          { type: 'button', class: 'btn primary', dataset: { act: 'ring', id: b.id }, disabled: state.ui.busy[ringKey] || ringing || noApp },
          state.ui.busy[ringKey] ? 'Ringing…' : ringing ? 'Ringing the app…' : 'Ring the customer',
        ),
        h(
          'span',
          { class: 'hint' },
          noApp
            ? 'This customer booked without the app, so there is nothing to ring. Call them on their number instead.'
            : "Rings the customer's CarFix app. The assistant asks if they want to keep the time, change it or cancel.",
        ),
      ),
    );
    if (noteShows) kids.push(h('p', { class: 'action-note', role: 'status' }, note.text));
    kids.push(actionError(ringKey));
  }

  if (b.canCancel) {
    if (state.ui.confirm === b.id) {
      kids.push(
        h(
          'div',
          { class: 'confirm' },
          h('p', null, `Cancel ${b.id}? The customer and the mechanic will see it is cancelled.`),
          h('button', { type: 'button', class: 'btn danger solid', dataset: { act: 'cancel-yes', id: b.id }, disabled: state.ui.busy[cancelKey] }, state.ui.busy[cancelKey] ? 'Cancelling…' : 'Yes, cancel'),
          h('button', { type: 'button', class: 'btn ghost', dataset: { act: 'cancel-no', id: b.id }, disabled: state.ui.busy[cancelKey] }, 'Keep'),
        ),
      );
    } else {
      kids.push(h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn danger', dataset: { act: 'cancel', id: b.id } }, 'Cancel booking')));
    }
    kids.push(actionError(cancelKey));
  }

  return h('section', { class: `panel${b.reminderDue && !b.reminder ? ' due' : ''}`, 'aria-label': 'Reminder and actions' }, kids);
}

function finalPrice(fq) {
  const status = {
    pending: { tone: 'amber', text: 'Waiting for the customer to approve' },
    approved: { tone: 'go', text: 'Approved by the customer' },
    declined: { tone: 'stop', text: 'Declined by the customer' },
  }[fq.status] || { tone: '', text: cap(fq.status) };
  return section(
    'Final price from the mechanic',
    h(
      'table',
      { class: 'price-table' },
      h(
        'tbody',
        null,
        (fq.items || []).map((i) => h('tr', null, h('td', null, i.label), h('td', null, inr(i.amount)))),
        h('tr', { class: 'total' }, h('td', null, 'Total'), h('td', null, inr(fq.total))),
      ),
    ),
    h(
      'p',
      { class: 'price-state' },
      chip(status),
      h('span', { class: 'muted' }, dots(fq.sentAt && `sent ${clock(fq.sentAt)}`, fq.decidedAt && `answered ${clock(fq.decidedAt)}`)),
    ),
  );
}

function nsDetail(n) {
  const v = state.view;
  const callKnown = n.callId && v.callsById.has(n.callId);
  return h(
    'article',
    null,
    h(
      'header',
      { class: 'd-head' },
      h(
        'div',
        null,
        h('p', { class: 'd-kicker' }, 'Not serviceable now'),
        h('h2', null, n.city || 'City not given'),
        h('p', { class: 'd-sub' }, dots(n.source === 'call' ? 'From a call' : 'From the sign-up', clock(n.at))),
      ),
      h('div', { class: 'd-chips' }, chip({ tone: n.source === 'call' ? 'blue' : '', text: n.source === 'call' ? 'Call' : 'Sign-up' })),
    ),
    h(
      'div',
      { class: 'd-body' },
      h('p', { class: 'muted' }, 'We do not serve this place yet. Message them when CarFix starts there.'),
      h(
        'dl',
        { class: 'facts' },
        customerFact({ name: n.name, phone: n.phone }),
        fact('Place they said', [line(n.city || none('Not given')), n.area ? small(n.area) : null]),
        fact('What they needed', n.problem ? h('span', { class: 'quote' }, `“${n.problem}”`) : none('Not said'), true),
        fact('Language', n.lang ? languageName(n.lang) : none('Not known')),
        fact('Where it came from', callKnown ? h('a', { href: hrefFor('c', n.callId) }, 'Open the call') : n.source === 'call' ? 'A call' : 'The sign-up in the app'),
      ),
    ),
  );
}

/* ---------- actions ---------- */

function setBusy(key, on) {
  if (on) state.ui.busy[key] = true;
  else delete state.ui.busy[key];
}

function replaceCall(agent) {
  if (!agent || !state.data) return;
  const calls = state.data.calls.map((c) => (c.callId === agent.callId ? agent : c));
  state.data = { ...state.data, calls };
  state.view = derive(state.data);
}

function replaceBooking(booking) {
  if (!booking || !state.data) return;
  const bookings = state.data.bookings.map((b) => (b.id === booking.id ? booking : b));
  state.data = { ...state.data, bookings };
  state.view = derive(state.data);
}

async function act(action, id, mechanicId) {
  if (action === 'assign') {
    const key = `assign:${id}`;
    if (state.ui.busy[key]) return;
    delete state.ui.errors[key];
    state.ui.busy[key] = mechanicId;
    render();
    try {
      replaceBooking((await api(`/api/desk/bookings/${encodeURIComponent(id)}/assign`, { mechanicId })).booking);
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        setBusy(key, false);
        return signedOut(err);
      }
      state.ui.errors[key] = err.message;
    }
    setBusy(key, false);
    render();
    soon();
    return;
  }
  if (action === 'cancel') {
    state.ui.confirm = id;
    delete state.ui.errors[`cancel:${id}`];
    return render();
  }
  if (action === 'cancel-no') {
    state.ui.confirm = null;
    return render();
  }

  const key = { take: `take:${id}`, ring: `ring:${id}`, 'cancel-yes': `cancel:${id}` }[action];
  if (!key || state.ui.busy[key]) return;
  delete state.ui.errors[key];
  setBusy(key, true);
  render();
  try {
    if (action === 'take') {
      const result = await api('/api/desk/take', { callId: id });
      replaceCall(result.agent);
    } else if (action === 'ring') {
      const result = await api('/api/desk/remind', { bookingId: id });
      if (result.online === false) {
        state.ui.notes[key] = {
          at: result.ring?.at,
          text: "The customer's app isn't open right now, so it may not ring. If nobody picks up, the booking stays as it is.",
        };
      } else delete state.ui.notes[key];
    } else if (action === 'cancel-yes') {
      const result = await api('/api/desk/cancel', { bookingId: id });
      replaceBooking(result.booking);
      state.ui.confirm = null;
    }
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      setBusy(key, false);
      return signedOut(err);
    }
    state.ui.errors[key] = err.message;
  }
  setBusy(key, false);
  render();
  soon();
}

/* ---------- events ---------- */

$('tabs').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-tab]');
  if (btn) setTab(btn.dataset.tab);
});

$('tabs').addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
  const i = TABS.findIndex((t) => t.id === state.tab);
  const next = TABS[(i + (event.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
  setTab(next.id);
  $(`tab-${next.id}`)?.focus();
});

$('tiles').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-tab]');
  if (btn) setTab(btn.dataset.tab);
});

$('detail').addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-act]');
  if (btn && !btn.disabled) act(btn.dataset.act, btn.dataset.id, btn.dataset.mech);
});

/** Keep "waiting 3 min" and live call clocks moving without redrawing. */
function tick() {
  for (const el of document.querySelectorAll('[data-ago]')) {
    const text = ago(Number(el.dataset.ago));
    if (el.textContent !== text) el.textContent = text;
  }
  for (const el of document.querySelectorAll('[data-wait]')) {
    const text = waited(Number(el.dataset.wait));
    if (el.textContent !== text) el.textContent = text;
  }
  for (const el of document.querySelectorAll('[data-since]')) {
    const text = since(Number(el.dataset.since));
    if (el.textContent !== text) el.textContent = text;
  }
}

/* ---------- start ---------- */

async function init() {
  state.sel = readHash();
  renderLive();
  let delay = 1000;
  for (;;) {
    try {
      state.config = await api('/api/config');
      break;
    } catch {
      $('liveText').textContent = 'Reconnecting…';
      $('live').dataset.state = 'reconnecting';
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 15000);
    }
  }
  if (state.config.brand) $('brand').textContent = state.config.brand;
  setInterval(tick, 1000);
  // On your own machine with no passcode the desk is open; otherwise sign in (once per tab).
  if (state.config.staffAuth === 'open' || staffSession()) {
    staffResume(() => lock('Your sign-in has ended. Sign in again.'));
    openDesk();
  } else lock('');
}

init();
