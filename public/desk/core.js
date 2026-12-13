/*
  CarFix service desk: what every page shares.

  - h() builds elements. Strings become text, so a caller's words are never
    read as HTML. Styles go through el.style (the page's security policy
    blocks style attributes).
  - api() talks to the server with this person's staff sign-in (their own
    email and password, public/staff-session.js: header x-staff-token).
  - Pages register with page(id, { render, refresh? }). render(main, params)
    draws the page; refresh(main, params), if given, updates it in place when
    new data arrives (pages with forms use it, so typing is never lost).
  - state.data is GET /api/desk, kept fresh by live updates.
*/

import { staffSession, staffHeaders } from '../staff-session.js';

export const $ = (id) => document.getElementById(id);

/* ---------- elements ---------- */

const SVG_NS = 'http://www.w3.org/2000/svg';

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (key === 'style') for (const [k, v] of Object.entries(value)) el.style.setProperty(k, v);
      else if (key === 'on') for (const [k, fn] of Object.entries(value)) el.addEventListener(k, fn);
      else if (key === 'disabled' || key === 'hidden' || key === 'checked') el[key] = Boolean(value);
      else if (key === 'value') el.value = value;
      else el.setAttribute(key, value === true ? '' : String(value));
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false || kid === '') continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}

/** An SVG element from a few child tags (icons and charts). */
export function s(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v));
  for (const kid of kids.flat()) if (kid) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}

export const ICONS = {
  car: '<path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2"/><circle cx="7" cy="17" r="2"/><path d="M9 17h6"/><circle cx="17" cy="17" r="2"/>',
  phone: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/>',
  headset: '<path d="M3 11h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5Zm0 0a9 9 0 1 1 18 0m0 0v5a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3Z"/><path d="M21 16v2a4 4 0 0 1-4 4h-5"/>',
  cal: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  pinOff: '<path d="M12.75 7.09a3 3 0 0 1 2.16 2.16"/><path d="M17.07 17.07c-1.63 2.17-3.53 3.91-4.47 4.73a1 1 0 0 1-1.2 0C9.54 20.19 4 14.99 4 10a8 8 0 0 1 1.43-4.57"/><path d="m2 2 20 20"/><path d="M8.48 2.82A8 8 0 0 1 20 10c0 1.18-.31 2.38-.81 3.53"/><path d="M9.13 9.13a3 3 0 0 0 3.74 3.74"/>',
  history: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5M12 7v5l4 2"/>',
  chart: '<path d="M3 3v18h18"/><path d="M7 16v-4M12 16V8M17 16v-7"/>',
  chip: '<rect x="5" y="5" width="14" height="14" rx="2"/><path d="M9 9h6v6H9zM9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4M12 17h.01"/>',
  bell: '<path d="M10.27 21a2 2 0 0 0 3.46 0"/><path d="M3.26 15.33A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.67C19.41 13.96 18 12.5 18 8A6 6 0 0 0 6 8c0 4.5-1.41 5.96-2.74 7.33"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  ext: '<path d="M7 17 17 7M7 7h10v10"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  arrow: '<path d="M5 12h14M12 5l7 7-7 7"/>',
  back: '<path d="M19 12H5M12 19l-7-7 7-7"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  chev: '<path d="m9 18 6-6-6-6"/>',
  chevD: '<path d="m6 9 6 6 6-6"/>',
  pin: '<path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 0 1 16 0z"/><circle cx="12" cy="10" r="3"/>',
  tag: '<path d="M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><circle cx="7" cy="7" r="1.5"/>',
  lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  ear: '<path d="M6 8.5a6.5 6.5 0 1 1 13 0c0 6-6 6-6 10a3.5 3.5 0 1 1-7 0"/><path d="M15 8.5a2.5 2.5 0 0 0-5 0v1a2 2 0 1 1 0 4"/>',
  brain: '<path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/><path d="M12 5v13"/>',
  speak: '<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
};

export function icon(name, size = 20, sw = 2) {
  const el = s('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': sw, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
  el.innerHTML = ICONS[name] || '';
  return el;
}

/* ---------- words and numbers ---------- */

const money = new Intl.NumberFormat('en-IN');
export const inr = (n) => `₹${money.format(Math.round(Number(n) || 0))}`;
export const inrRange = (low, high) => (low === high ? inr(low) : `${inr(low)} – ${inr(high)}`);
export const rupees = (n, digits = 2) => `₹${(Number(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
export const num = (n) => money.format(Math.round(Number(n) || 0));
export const cap = (t) => (t ? t.charAt(0).toUpperCase() + t.slice(1) : '');
export const plural = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
export const kilo = (n) => (n >= 10000 ? `${Math.round(n / 1000)}K` : n >= 1000 ? `${(n / 1000).toFixed(1)}K` : num(n));

const sameDay = (a, b) => a.toDateString() === b.toDateString();
export function timeOf(ms) {
  return new Date(ms).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }).replace(' ', ' ').toLowerCase();
}
export function when(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const now = new Date();
  if (sameDay(d, now)) return `Today, ${timeOf(ms)}`;
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (sameDay(d, y)) return `Yesterday, ${timeOf(ms)}`;
  return `${d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}, ${timeOf(ms)}`;
}
export const isToday = (ms) => Boolean(ms) && sameDay(new Date(ms), new Date());

/** 0:08, 2:41, 1:02:10 */
export function clockText(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const hh = Math.floor(sec / 3600);
  const mm = Math.floor((sec % 3600) / 60);
  const ss = String(sec % 60).padStart(2, '0');
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}
export const sinceText = (ms) => clockText((Date.now() - ms) / 1000);
export function minsText(ms) {
  const min = Math.max(0, Math.round(ms / 60000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

/** Live-updating times: "0:08" since, or "14 min left". */
export const sinceEl = (ms, cls = '') => h('span', { class: `tabular ${cls}`.trim(), dataset: { since: ms } }, sinceText(ms));
export const leftEl = (ms, cls = '') => h('span', { class: `tabular ${cls}`.trim(), dataset: { left: ms } }, leftText(ms));
export function leftText(ms) {
  const left = ms - Date.now();
  return left > 0 ? `${minsText(left)} left` : `${minsText(-left)} late`;
}

export function phoneText(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  return d.length === 10 ? `+91 ${d.slice(0, 5)} ${d.slice(5)}` : String(phone || '');
}
export function phoneLink(phone) {
  if (!phone) return null;
  const d = String(phone).replace(/\D/g, '');
  return h('a', { href: d.length === 10 ? `tel:+91${d}` : `tel:${d}`, class: 'tel' }, phoneText(phone));
}

/** Their name; else their number; else "New caller". Works for a call or a booking. */
export const callerName = (c) => (c && c.customer && (c.customer.name || (c.customer.phone && phoneText(c.customer.phone)))) || 'New caller';

/* ---------- small pieces ---------- */

export const label = (text, extra = '') => h('span', { class: `label ${extra}`.trim() }, text);
export const chip = (text, tone = 'grey', extra = '') => h('span', { class: `chip ${tone} ${extra}`.trim() }, text);

/** btn('Take this call', { kind: 'primary' | 'outline' | 'red' | 'white' | 'ghost' | 'link', icon, size: 'sm' | 'lg', on }) */
export function btn(text, opts = {}) {
  const { kind = 'primary', icon: ic, size = '', on, type = 'button', disabled, title, extra = '' } = opts;
  return h('button', { type, class: `btn ${kind} ${size} ${extra}`.trim(), disabled, title, on: on ? { click: on } : null }, ic ? icon(ic, size === 'sm' ? 16 : 18) : null, text);
}

const AVATAR = {
  meena: ['#DDF0E8', '#0B5E45'],
  anjali: ['#FCEBC4', '#7A4E00'],
  sanjay: ['#E3E7F5', '#2F3E73'],
  fatima: ['#F5E1EA', '#7A2E4E'],
  thomas: ['#ECE6F6', '#4A3B78'],
  lakshmi: ['#E1EEF5', '#1F4E6B'],
};
/** A round initial. `who` is a desk person ({id, name}) or any name. */
export function avatar(who, size = 40) {
  const name = typeof who === 'string' ? who : who && who.name;
  const [bg, fg] = (who && AVATAR[who.id]) || ['#E7E1D5', '#1D1B18'];
  return h('span', { class: 'avatar', style: { width: `${size}px`, height: `${size}px`, 'font-size': `${Math.round(size * 0.42)}px`, background: bg, color: fg } }, (name || '?').charAt(0).toUpperCase());
}

export const presence = (st) => h('span', { class: `presence ${st}` });
export const STATE_TEXT = { free: 'Available', call: 'On a call', away: 'Away', off: 'Off the desk' };

export const card = (cls, ...kids) => h('section', { class: `card ${cls || ''}`.trim() }, ...kids);
export function tile(name, value, sub, extra) {
  return h('div', { class: 'card tile' }, h('span', { class: 'tile-name' }, name), h('b', { class: 'tile-value' }, value), sub ? h('span', { class: 'tile-sub' }, sub) : null, extra || null);
}
export function pageHead(title, sub, right) {
  return h('header', { class: 'page-head' }, h('div', { class: 'page-title' }, h('h1', { text: title }), sub ? h('p', {}, sub) : null), right ? h('div', { class: 'page-tools' }, right) : null);
}
export const empty = (title, text) => h('div', { class: 'empty' }, h('b', { text: title }), text ? h('p', { text }) : null);
export function livePill() {
  const ok = state.streamOpen;
  return h('span', { class: `live-pill ${ok ? '' : 'off'}`.trim() }, h('span', { class: 'dot' }), ok ? 'Live' : 'Reconnecting…');
}
/** A tab strip: tabs([{id, text, n?}], current, (id) => …) */
export function tabs(list, current, onPick, extra = '') {
  return h(
    'div',
    { class: `tabs ${extra}`.trim(), role: 'tablist' },
    list.map((t) =>
      h('button', { type: 'button', role: 'tab', 'aria-selected': t.id === current ? 'true' : 'false', class: t.id === current ? 'on' : '', on: { click: () => onPick(t.id) } }, t.text, t.n != null ? h('span', { class: 'n' }, String(t.n)) : null),
    ),
  );
}
/** A horizontal bar (0..1), with an optional tone: green | light | blue | amber | plum. */
export const bar = (share, tone = 'green') =>
  h('span', { class: 'hbar' }, h('span', { class: `fill ${tone}`, style: { width: `${Math.max(0, Math.min(1, share || 0)) * 100}%` } }));

/* ---------- a drawer on the right, and short messages ---------- */

export const drawer = {
  open(content, onClose) {
    const root = $('drawer');
    root.replaceChildren(
      h('div', { class: 'scrim', on: { click: () => drawer.close() } }),
      h('aside', { class: 'drawer-panel', role: 'dialog', 'aria-modal': 'true' }, content),
    );
    root.hidden = false;
    drawer.onClose = onClose || null;
    document.addEventListener('keydown', drawer.esc);
  },
  close() {
    const root = $('drawer');
    if (root.hidden) return;
    root.hidden = true;
    root.replaceChildren();
    document.removeEventListener('keydown', drawer.esc);
    const fn = drawer.onClose;
    drawer.onClose = null;
    if (fn) fn();
  },
  esc(e) {
    if (e.key === 'Escape') drawer.close();
  },
  get isOpen() {
    return !$('drawer').hidden;
  },
};

let toastTimer = null;
export function toast(text, tone = '') {
  const el = $('toast');
  el.className = `toast ${tone}`.trim();
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 4000);
}

/* ---------- state and the server ---------- */

// Who is on this screen ({id, name, lead, speaks, …} from the sign-in), kept for this tab
// only, like the sign-in itself (sessionStorage, in staff-session.js).
const ME_KEY = 'carfix-desk-me';

function savedMe() {
  try {
    return staffSession() ? JSON.parse(sessionStorage.getItem(ME_KEY) || 'null') : null;
  } catch {
    return null;
  }
}

export const state = {
  me: savedMe(),
  data: null,
  route: { page: 'needs', params: [] },
  streamOpen: false,
  cache: {}, // pages keep fetched extras here (analytics, cost…)
  // The live line to callers on hold (the voice socket, role desk): see desk.js.
  voice: { status: 'off', note: '', offer: null, onCall: null, muted: false, words: [] },
};

export const signedIn = () => Boolean(staffSession() && state.me);

export function saveMe(me) {
  state.me = me;
  try {
    if (me) sessionStorage.setItem(ME_KEY, JSON.stringify(me));
    else sessionStorage.removeItem(ME_KEY);
  } catch {
    /* private window: this page only */
  }
}

/** Pages that show free times listen here; they look again when a time is booked or held (live 'slots'). */
export const slotWatchers = new Set();

export async function api(path, body, method) {
  const headers = { accept: 'application/json', ...staffHeaders() };
  const opts = { headers, cache: 'no-store' };
  if (body !== undefined) {
    opts.method = method || 'POST';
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
    const err = Object.assign(new Error(message), { status: res.status, code: json.code, what: json.what, reason: json.reason });
    if (res.status === 401 && ['sign_in', 'staff_signed_out', 'passcode'].includes(json.code)) hooks.signedOut(err);
    throw err;
  }
  return json;
}

/* ---------- pages ---------- */

export const pages = new Map();
export const hooks = {
  signedOut: () => {},
  rerender: () => {},
  refreshData: () => {},
  // The live line (desk.js): take a caller on hold, end the call, mute.
  voiceAccept: () => false,
  voiceEnd: () => {},
  voiceMute: () => {},
  voiceConnect: () => {},
};

/** Register a page: page('live', { render(main, params), refresh?(main, params) }). */
export function page(id, def) {
  pages.set(id, def);
}

/** Go to a page: go('needs'), go('call', callId). */
export function go(pageId, ...params) {
  const hash = `#${[pageId, ...params.filter((p) => p != null && p !== '')].map(encodeURIComponent).join('/')}`;
  if (location.hash === hash) hooks.rerender();
  else location.hash = hash;
}

export const rerender = () => hooks.rerender();
export const refreshData = () => hooks.refreshData();

/* ---------- reading the overview ---------- */

export const me = () => (state.data && state.me && state.data.people.find((p) => p.id === state.me.id)) || null;
export const person = (id) => (state.data ? state.data.people.find((p) => p.id === id) : null);

export const isBooked = (c) => c.status === 'booked' || Boolean(c.desk && c.desk.outcome === 'booked');
export const isOpenHandoff = (c) => c.status === 'handoff' && !(c.desk && c.desk.outcome);

/** Handed-over calls nobody has taken yet. */
export const waiting = () => (state.data ? state.data.calls.filter((c) => isOpenHandoff(c) && !c.takenBy) : []);
export const ringsMe = (c) => Boolean(c.route && state.me && c.route.ringing.includes(state.me.id));
/** Bookings the desk must find a mechanic for again. */
export const needsMechanic = () => (state.data ? state.data.bookings.filter((b) => b.needsMechanic) : []);

export const REASON = {
  emergency: 'Emergency',
  complaint: 'Complaint',
  caller_asked: 'Asked for a person',
  unsure: 'Couldn’t understand',
  no_coverage: 'No free mechanic',
  turn_limit: 'Call ran long',
  off_topic: 'Went off topic',
  frustrated: 'Caller was annoyed',
};
export const REASON_LONG = {
  emergency: 'An emergency',
  complaint: 'A complaint',
  caller_asked: 'The caller asked for a person',
  unsure: 'The assistant couldn’t understand',
  no_coverage: 'No free mechanic for that area',
  turn_limit: 'The call ran too long',
  off_topic: 'The caller kept going off topic',
  frustrated: 'The caller was annoyed with the assistant',
};
export const OUTCOME = {
  booked: 'Booked',
  no_booking: 'Didn’t want to book',
  no_answer: 'Didn’t answer',
  not_car: 'Not a car problem',
  duplicate: 'Already sorted',
  call_later: 'Will call back later',
};

/** How a call ended, as a chip: { text, tone }. */
export function ending(c) {
  if (c.status === 'in_progress') return { text: 'On the call', tone: 'green' };
  if (c.kind === 'reminder') {
    const t = { kept: 'Reminder: kept', moved: 'Reminder: moved', cancelled: 'Reminder: cancelled', none: 'Reminder: no answer' };
    return { text: t[c.outcome] || 'Reminder call', tone: c.outcome === 'cancelled' ? 'red' : 'grey' };
  }
  if (c.status === 'booked') return { text: `Booked ${c.booking ? c.booking.id : ''}`.trim(), tone: 'green' };
  if (c.status === 'handoff') {
    if (c.desk && c.desk.outcome === 'booked') return { text: `Booked by ${c.desk.by}`, tone: 'green' };
    if (c.desk && c.desk.outcome) return { text: `${c.desk.by}: ${OUTCOME[c.desk.outcome] || 'done'}`, tone: 'grey' };
    if (c.handoffReason === 'emergency') return { text: c.takenBy ? `Emergency · ${c.takenBy.name}` : 'Emergency', tone: 'red' };
    return { text: c.takenBy ? `With ${c.takenBy.name}` : 'Handed to a person', tone: 'amber' };
  }
  if (c.status === 'quoted') return { text: 'Price only', tone: 'green-soft' };
  if (c.status === 'not_served') return { text: 'Not serviceable now', tone: 'grey' };
  if (c.status === 'abandoned') return { text: 'Hung up', tone: 'grey' };
  return { text: cap(String(c.status || 'Ended').replace(/_/g, ' ')), tone: 'grey' };
}

/** "AC service · Indiranagar": what the caller wanted, and where. */
export function wanted(c) {
  const what = c.job ? cap(c.job.name) : c.summary || (c.problem ? c.problem.slice(0, 40) : null);
  const where = c.area && c.area.name && c.area.name !== 'Area not given' ? c.area.name : null;
  return [what, where].filter(Boolean).join(' · ') || '—';
}
