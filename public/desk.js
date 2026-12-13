/*
  CarFix service desk: the frame around every page.

  Sign in as yourself (your own CarFix email and password) -> the rail on the
  left (pages, counts, the assistant today, your status) -> the page from the
  address (#voiceai, the default; #ondemand; and, not in the rail any more
  but still working: #needs, #call/<id>, #live, #bookings, #notserv, #calls,
  #analytics, #ai, #team).

  The server only says "something changed" (server-sent events); the desk
  then fetches /api/desk again. It also refreshes every 10 seconds in case
  the live link drops. A caller on hold offered to you plays a short tone; a
  new caller waiting or a new callback beeps (a bell in the rail mutes it).

  While you are Available the page keeps the live line open (the voice
  socket, role desk, public/voice-client.js): callers waiting on hold are
  offered to you, and "Take this call" puts you on the line with them.
*/

import { $, h, icon, api, state, saveMe, signedIn, slotWatchers, pages, hooks, go, me, waiting, ringsMe, needsMechanic, avatar, presence, btn, toast, sinceText, STATE_TEXT, isToday, inr, callerName, drawer } from './desk/core.js';
import { staffSignIn, staffSignOut, staffResume, staffHeaders, staffQuery, forget } from './staff-session.js';
import './desk/needs.js';
import './desk/ops.js';
import './desk/insights.js';
import './desk/ondemand.js';
import './desk/voiceai.js';

const POLL_MS = 10_000;
// hidden: out of the rail for the Voice AI pitch; the page and its address still work.
const NAV = [
  [
    { id: 'voiceai', text: 'Voice AI', icon: 'speak' },
    { id: 'ondemand', text: 'On demand', icon: 'wrench' },
    { id: 'needs', text: 'Needs you', icon: 'headset', hidden: true },
    { id: 'live', text: 'Live calls', icon: 'phone', hidden: true },
    { id: 'bookings', text: 'Bookings', icon: 'cal', hidden: true },
    { id: 'notserv', text: 'Not serviceable', icon: 'pinOff', hidden: true },
    { id: 'calls', text: 'All calls', icon: 'history', hidden: true },
  ],
  [
    { id: 'analytics', text: 'Analytics', icon: 'chart', hidden: true },
    { id: 'ai', text: 'AI and cost', icon: 'chip', hidden: true },
  ],
  [{ id: 'team', text: 'Team', icon: 'users', hidden: true }],
];
const HEADS = ['', 'Insights', 'People'];
const DEFAULT_PAGE = 'voiceai';
const PAGE_OF = { call: 'needs' }; // which rail item a page belongs to

/* ---------- signing in ---------- */

// mode: 'email' with Supabase accounts; otherwise 'passcode': pick your name, type the team passcode.
const signin = { email: '', available: true, busy: false, error: '', mode: null, people: [], open: false };

async function loadSignInMode() {
  try {
    const c = await (await fetch('/api/config', { cache: 'no-store' })).json();
    signin.mode = c.staffAuth === 'email' ? 'email' : 'passcode';
    signin.open = c.staffAuth === 'open';
    signin.people = Array.isArray(c.deskPeople) ? c.deskPeople : [];
  } catch {
    signin.mode = 'email';
  }
}

async function showSignIn(message = '') {
  $('app').hidden = true;
  $('signin').hidden = false;
  stopLive();
  hangUpLine();
  if (message) signin.error = message;
  if (!signin.mode) await loadSignInMode();
  drawSignIn();
}

function drawSignIn() {
  if (signin.mode === 'passcode' && signin.people.length) return drawPasscodeSignIn();
  const email = h('input', { class: 'input', type: 'email', id: 'email', autocomplete: 'username', maxlength: 200, required: true, value: signin.email, placeholder: 'you@carfix.in' });
  const pass = h('input', { class: 'input', type: 'password', id: 'pass', autocomplete: 'current-password', maxlength: 200, required: true });
  const sw = h('button', {
    type: 'button',
    class: 'switch',
    role: 'switch',
    'aria-checked': String(signin.available),
    'aria-label': 'Start as Available',
    on: {
      click: () => {
        signin.available = !signin.available;
        sw.setAttribute('aria-checked', String(signin.available));
      },
    },
  });
  const form = h(
    'form',
    { class: 'card signin-card', on: { submit: (e) => doSignIn(e, email.value, pass.value) } },
    h('span', { class: 'mark' }, icon('car', 24)),
    h('div', {}, h('h1', { text: 'Who’s on the desk?' }), h('p', { class: 'sub' }, 'Sign in as yourself. Callers on hold are offered to you in your languages, and the team sees who took what.')),
    h('label', { class: 'field' }, h('span', {}, 'Email'), email),
    h('label', { class: 'field' }, h('span', {}, 'Password'), pass),
    h(
      'div',
      { class: 'switch-row' },
      h('span', {}, h('b', {}, 'Start as Available'), h('small', {}, 'Callers waiting on hold in your languages are offered to you, and you can talk to them here. Use headphones.')),
      sw,
    ),
    signin.error ? h('p', { class: 'form-error', role: 'alert' }, signin.error) : null,
    btn(signin.busy ? 'Opening…' : 'Open the desk', { type: 'submit', size: 'lg', extra: 'block', disabled: signin.busy }),
    h('p', { class: 'muted', style: { 'font-size': '14px' } }, 'Your CarFix email and password. No account yet? Ask the person who runs CarFix.'),
  );
  $('signin').replaceChildren(form);
  (signin.email ? pass : email).focus();
}

/** No Supabase (a laptop, a demo): who you are from the team list, and the team passcode. */
function drawPasscodeSignIn() {
  if (!signin.people.some((p) => p.email === signin.email)) signin.email = signin.people[0].email;
  const who = h(
    'select',
    { class: 'input', id: 'who', on: { change: (e) => (signin.email = e.target.value) } },
    ...signin.people.map((p) => h('option', { value: p.email, selected: p.email === signin.email }, `${p.name} · ${p.speaks.join(', ')}`)),
  );
  const pass = h('input', { class: 'input', type: 'password', id: 'pass', autocomplete: 'current-password', maxlength: 200, required: true, placeholder: 'Team passcode' });
  const sw = h('button', {
    type: 'button',
    class: 'switch',
    role: 'switch',
    'aria-checked': String(signin.available),
    'aria-label': 'Start as Available',
    on: {
      click: () => {
        signin.available = !signin.available;
        sw.setAttribute('aria-checked', String(signin.available));
      },
    },
  });
  const form = h(
    'form',
    { class: 'card signin-card', on: { submit: (e) => doSignIn(e, who.value, pass.value, 'passcode') } },
    h('span', { class: 'mark' }, icon('car', 24)),
    h('div', {}, h('h1', { text: 'Who’s on the desk?' }), h('p', { class: 'sub' }, 'Pick your name and type the team passcode. Callers on hold are offered to you in your languages.')),
    h('label', { class: 'field' }, h('span', {}, 'Your name'), who),
    h('label', { class: 'field' }, h('span', {}, 'Team passcode'), pass),
    h(
      'div',
      { class: 'switch-row' },
      h('span', {}, h('b', {}, 'Start as Available'), h('small', {}, 'Callers waiting on hold in your languages are offered to you, and you can talk to them here. Use headphones.')),
      sw,
    ),
    signin.error ? h('p', { class: 'form-error', role: 'alert' }, signin.error) : null,
    btn(signin.busy ? 'Opening…' : 'Open the desk', { type: 'submit', size: 'lg', extra: 'block', disabled: signin.busy }),
    h(
      'p',
      { class: 'muted', style: { 'font-size': '14px' } },
      signin.open ? 'No passcode is set on this computer, so any passcode opens the desk. Set STAFF_PASSCODE to require one.' : 'Ask the person who runs CarFix for the passcode.',
    ),
  );
  $('signin').replaceChildren(form);
  pass.focus();
}

async function doSignIn(e, email, password, mode = 'email') {
  e.preventDefault();
  if (signin.busy) return;
  signin.email = String(email || '').trim();
  if (!signin.email || !password) {
    signin.error = mode === 'passcode' ? 'Type the team passcode.' : 'Enter your email and password.';
    return drawSignIn();
  }
  signin.busy = true;
  signin.error = '';
  drawSignIn();
  unlockSound();
  try {
    const session = await staffSignIn(signin.email, password, () => showSignIn('Please sign in again.'));
    if (session.role !== 'desk' || !session.person) {
      forget();
      throw new Error(session.role === 'mechanic' ? 'This account is for the mechanic app.' : 'This account is not on the desk.');
    }
    saveMe(session.person);
    await api('/api/desk/signin', { available: signin.available });
    signin.busy = false;
    startApp();
    // Signing in is a click: the live line (microphone and sound) may start from it.
    if (signin.available) connectLine();
  } catch (err) {
    signin.busy = false;
    signin.error = err.status === 403 ? 'This account is for the mechanic app.' : mode === 'passcode' && err.status === 401 ? 'That passcode is not right.' : err.message;
    drawSignIn();
  }
}

hooks.signedOut = () => {
  forget();
  saveMe(null);
  showSignIn('Please sign in again.');
};

async function signOut() {
  hangUpLine();
  try {
    await api('/api/desk/signout', {});
  } catch {
    /* signed out either way */
  }
  await staffSignOut();
  saveMe(null);
  state.data = null;
  signin.error = '';
  showSignIn();
}

/* ---------- live data ---------- */

const live = { es: null, poll: null, inflight: false, again: false, debounce: null };

function startApp() {
  $('signin').hidden = true;
  $('app').hidden = false;
  connect();
  refresh();
  clearInterval(live.poll);
  live.poll = setInterval(refresh, POLL_MS);
}

function stopLive() {
  if (live.es) live.es.close();
  live.es = null;
  clearInterval(live.poll);
  state.streamOpen = false;
}

function connect() {
  if (live.es) live.es.close();
  live.es = new EventSource(`/api/desk/events?${staffQuery()}`);
  live.es.onopen = () => {
    state.streamOpen = true;
  };
  live.es.onmessage = (e) => {
    let type = '';
    try {
      type = JSON.parse(e.data).type || '';
    } catch {
      /* a plain "something changed" */
    }
    // A time was booked, held or let go: open calendars look again.
    if (type === 'slots' || type === 'booking') for (const fn of slotWatchers) fn();
    clearTimeout(live.debounce);
    live.debounce = setTimeout(refresh, 250);
  };
  live.es.onerror = () => {
    state.streamOpen = false;
  };
}

async function refresh() {
  if (!signedIn()) return;
  if (live.inflight) {
    live.again = true;
    return;
  }
  live.inflight = true;
  try {
    state.data = await api('/api/desk');
    noticeNewCallers();
    draw();
  } catch (err) {
    if (err.status !== 401 && !state.data) $('main').replaceChildren(h('div', { class: 'empty' }, h('b', {}, 'Can’t load the desk'), h('p', {}, err.message)));
  } finally {
    live.inflight = false;
    if (live.again) {
      live.again = false;
      refresh();
    }
  }
}
hooks.refreshData = refresh;

/* ---------- the address: which page ---------- */

function readRoute() {
  const parts = location.hash.replace(/^#/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const id = pages.has(parts[0]) ? parts[0] : DEFAULT_PAGE;
  return { page: id, params: parts.slice(1) };
}

let lastKey = '';
function draw(force = false) {
  if (!state.data || $('app').hidden) return;
  state.route = readRoute();
  drawRail();
  drawBanner();
  ringIfNew();
  const def = pages.get(state.route.page);
  const main = $('main');
  const key = `${state.route.page}/${state.route.params.join('/')}`;
  const top = main.scrollTop;
  if (key === lastKey && def.refresh && !force) def.refresh(main, state.route.params);
  else {
    def.render(main, state.route.params);
    main.scrollTop = key === lastKey ? top : 0;
  }
  lastKey = key;
}
/** Draw the page again from scratch, keeping the scroll (after an action on it). */
hooks.rerender = () => draw(true);

window.addEventListener('hashchange', () => {
  drawer.close();
  lastKey = '';
  draw();
});

/* ---------- the rail ---------- */

function counts() {
  const d = state.data;
  const today = d.calls.filter((c) => c.kind !== 'reminder' && isToday(c.startedAt));
  const todayDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const wait = waiting();
  return {
    needs: wait.length + needsMechanic().length + (d.callbacks || []).filter((x) => !x.done && !wait.some((c) => c.callId === x.callId)).length,
    needsRed: wait.some((c) => ringsMe(c) || c.handoffReason === 'emergency') || (d.callbacks || []).some((x) => !x.done && x.urgent),
    ringing: wait.some((c) => ringsMe(c) && c.route.stage === 'ringing'),
    live: d.calls.filter((c) => c.status === 'in_progress').length,
    bookings: d.bookings.filter((b) => b.slot.date === todayDate && b.status !== 'cancelled').length,
    notserv: d.notServiceable.length,
    calls: today.length,
  };
}

let meMenuOpen = false;

function drawRail() {
  const n = counts();
  const self = me();
  const people = state.data.people.filter((p) => p.state !== 'off');
  const nav = h('div', { class: 'nav' });
  NAV.forEach((group, gi) => {
    const shown = group.filter((item) => !item.hidden);
    if (!shown.length) return; // no empty heading
    if (HEADS[gi]) nav.append(h('span', { class: 'label' }, HEADS[gi]));
    for (const item of shown) {
      const current = (PAGE_OF[state.route.page] || state.route.page) === item.id;
      let count = null;
      if (item.id === 'needs') count = n.needs ? h('span', { class: `badge ${n.needsRed ? 'red' : ''} ${n.ringing || fresh.count ? 'ring' : ''}`.trim(), title: fresh.count ? `${fresh.count} new since you looked` : null }, String(n.needs)) : h('span', { class: 'count' }, '0');
      else if (item.id === 'live') count = h('span', { class: 'count' }, n.live ? h('span', { class: 'dot' }) : null, String(n.live));
      else if (item.id === 'team') count = h('span', { class: 'team-dots' }, people.slice(0, 3).map((p) => avatar(p, 24)));
      else if (n[item.id] != null) count = h('span', { class: 'count' }, String(n[item.id]));
      nav.append(h('a', { href: `#${item.id}`, title: item.text, 'aria-current': current ? 'page' : null }, icon(item.icon, 19), h('span', { class: 'text' }, item.text), count));
    }
  });
  const t = state.data.today;
  const todayCard = h(
    'div',
    { class: 'card today-card' },
    h('span', { class: 'label' }, 'The assistant today'),
    h('div', { class: 'big' }, h('b', {}, t.sortedPct == null ? '–' : `${t.sortedPct}%`), h('span', {}, 'sorted without a person')),
    h('div', { class: 'meter' }, h('span', { style: { width: `${t.sortedPct || 0}%` } })),
    h('span', { class: 'foot' }, `${t.calls} ${t.calls === 1 ? 'call' : 'calls'} · ${inr(t.spend)} of AI today`),
  );
  const awayText = self && self.awayUntil ? `Away · back ${new Date(self.awayUntil).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}` : 'Away';
  const status = !self ? '' : self.state === 'call' ? `On a call · ${sinceText(self.since)}` : self.state === 'away' ? awayText : STATE_TEXT[self.state];
  const meBtn = h(
    'button',
    {
      type: 'button',
      class: 'me-btn',
      'aria-expanded': String(meMenuOpen),
      on: {
        click: (e) => {
          e.stopPropagation();
          meMenuOpen = !meMenuOpen;
          drawRail();
        },
      },
    },
    h('span', { class: 'pic' }, avatar(state.me || '?', 36), self ? presence(self.state) : null),
    h('span', { class: 'who' }, h('b', {}, state.me ? state.me.name : ''), h('span', { dataset: self && self.state === 'call' ? { callSince: self.since } : {} }, status)),
    icon('chevD', 18),
  );
  const menu = meMenuOpen
    ? h(
        'div',
        { class: 'menu me-menu' },
        h('button', { type: 'button', on: { click: () => setStatus('available') } }, presence('free'), h('span', {}, 'Available', h('small', {}, 'Calls in your languages ring for you'))),
        h('button', { type: 'button', on: { click: () => setStatus('away', 15) } }, presence('away'), h('span', {}, 'Away for 15 minutes', h('small', {}, 'Nothing rings you'))),
        h('button', { type: 'button', on: { click: () => setStatus('away', 60) } }, presence('away'), h('span', {}, 'Away for an hour', h('small', {}, 'Lunch, a break'))),
        h('button', { type: 'button', on: { click: signOut } }, icon('logout', 18), h('span', {}, 'Sign out')),
      )
    : null;
  const bell = h(
    'button',
    {
      type: 'button',
      class: `bell-btn ${beeps.muted ? 'muted' : ''}`.trim(),
      'aria-pressed': String(!beeps.muted),
      title: beeps.muted ? 'New callers are silent. Click to hear a beep.' : 'A beep when a caller starts waiting or a callback comes in. Click to mute.',
      on: { click: toggleMute },
    },
    icon('bell', 17),
    beeps.muted ? 'Beeps off' : 'Beeps on',
  );
  $('rail').replaceChildren(
    h('div', { class: 'brand' }, h('span', { class: 'mark sm' }, icon('car', 19)), h('span', {}, h('b', {}, 'CarFix'), h('span', {}, 'Service desk'))),
    nav,
    todayCard,
    lineCard() || '', // replaceChildren would print a null as "null"
    bell,
    h('div', { class: 'tools-rel' }, meBtn, menu),
    h('div', { class: 'rail-links' }, h('a', { href: '/', target: '_blank', rel: 'noopener' }, 'Customer app ↗'), h('a', { href: '/mechanic', target: '_blank', rel: 'noopener' }, 'Mechanic app ↗')),
  );
}

document.addEventListener('click', () => {
  if (meMenuOpen) {
    meMenuOpen = false;
    drawRail();
  }
});

async function setStatus(status, minutes) {
  meMenuOpen = false;
  // Away: off the live line, so nobody on hold is offered to you. Available (a click): back on it.
  if (status === 'away') hangUpLine();
  else connectLine();
  try {
    await api('/api/desk/status', { status, awayUntil: minutes ? Date.now() + minutes * 60000 : null });
    await refresh();
  } catch (err) {
    toast(err.message, 'red');
  }
}

/* ---------- an emergency shows on every page ---------- */

function drawBanner() {
  const slot = $('banner');
  const sos = waiting().find((c) => c.handoffReason === 'emergency');
  if (!sos || (state.route.page === 'needs' && (state.route.params[0] || '') === sos.callId)) return slot.replaceChildren();
  const where = sos.area && sos.area.name ? `, car in ${sos.area.name}` : '';
  const since = sos.handedAt || sos.endedAt;
  slot.replaceChildren(
    h(
      'div',
      { class: 'banner', role: 'alert' },
      icon('alert', 22),
      h('span', { class: 'text' }, h('b', {}, `Emergency${sos.summary ? `: ${sos.summary.replace(/\.$/, '')}` : ''}.`), ` ${callerName(sos)}${where}, speaks ${sos.language}.`),
      h('b', { class: 'tabular' }, 'Waiting ', h('span', { dataset: { since } }, sinceText(since))),
      btn('Take this call', { kind: 'white', on: () => go('needs', sos.callId) }),
    ),
  );
}

/* ---------- a call ringing you ---------- */

let audio = null;
const rung = new Set();

function unlockSound() {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
  } catch {
    audio = null;
  }
}
document.addEventListener('pointerdown', unlockSound, { once: true });

function tone() {
  if (!audio) return;
  const t = audio.currentTime;
  [880, 660, 880].forEach((f, i) => {
    const o = audio.createOscillator();
    const g = audio.createGain();
    o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t + i * 0.22);
    g.gain.exponentialRampToValueAtTime(0.18, t + i * 0.22 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.22 + 0.2);
    o.connect(g).connect(audio.destination);
    o.start(t + i * 0.22);
    o.stop(t + i * 0.22 + 0.21);
  });
}

function ringIfNew() {
  // A caller on hold offered to you on the live line rings too.
  const offered = state.voice.offer && state.voice.offer.packet && state.voice.offer.packet.callId;
  const mine = waiting().filter((c) => ringsMe(c) || c.callId === offered);
  let fresh = false;
  for (const c of mine) {
    const key = `${c.callId}|${c.route ? c.route.stage : ''}`;
    if (!rung.has(key)) {
      rung.add(key);
      fresh = true;
    }
  }
  if (fresh && me() && me().state === 'free') tone();
  document.title = mine.length ? `(${mine.length}) Ringing · CarFix desk` : 'Service desk · CarFix';
}

/* ---------- times that keep themselves up to date ---------- */

setInterval(() => {
  for (const el of document.querySelectorAll('[data-since]')) el.textContent = sinceText(Number(el.dataset.since));
  for (const el of document.querySelectorAll('[data-call-since]')) el.textContent = `On a call · ${sinceText(Number(el.dataset.callSince))}`;
  for (const el of document.querySelectorAll('[data-left]')) {
    const left = Number(el.dataset.left) - Date.now();
    const min = Math.max(0, Math.round(Math.abs(left) / 60000));
    el.textContent = left > 0 ? `${min} min left` : `${min} min late`;
  }
}, 1000);

/* ---------- new callers waiting, and callbacks: a beep and a badge ---------- */

const MUTE_KEY = 'carfix-desk-beeps-off';
const beeps = { seen: null, muted: readMute() };
const fresh = { count: 0 };

function readMute() {
  try {
    return localStorage.getItem(MUTE_KEY) === '1';
  } catch {
    return false;
  }
}

function toggleMute(e) {
  e.stopPropagation();
  beeps.muted = !beeps.muted;
  try {
    localStorage.setItem(MUTE_KEY, beeps.muted ? '1' : '0');
  } catch {
    /* private window: for this page only */
  }
  unlockSound();
  if (!beeps.muted) beep();
  drawRail();
}

/** A short two-note beep (made here: no sound files). */
function beep() {
  if (!audio || beeps.muted) return;
  const t = audio.currentTime;
  [988, 1319].forEach((f, i) => {
    const o = audio.createOscillator();
    const g = audio.createGain();
    o.type = 'sine';
    o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t + i * 0.12);
    g.gain.exponentialRampToValueAtTime(0.15, t + i * 0.12 + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.12 + 0.11);
    o.connect(g).connect(audio.destination);
    o.start(t + i * 0.12);
    o.stop(t + i * 0.12 + 0.12);
  });
}

/** Compare the waiting callers and callbacks with the last look: new ones beep (not on the first load). */
function noticeNewCallers() {
  const d = state.data;
  const ids = new Set([...(d.waiting || []).map((t) => `w|${t.ticketId}`), ...(d.callbacks || []).filter((x) => !x.done).map((x) => `c|${x.ticketId}`)]);
  if (beeps.seen) {
    const added = [...ids].filter((id) => !beeps.seen.has(id));
    if (added.length) {
      if (state.route.page !== 'needs') fresh.count += added.length;
      beep();
    }
  }
  if (state.route.page === 'needs') fresh.count = 0;
  beeps.seen = ids;
}
window.addEventListener('hashchange', () => {
  if (location.hash.startsWith('#needs')) fresh.count = 0;
});

/* ---------- the live line: callers on hold, over the voice socket ---------- */

const line = { conn: null, wanted: false };

/** Ask the server for a desk session with this person's sign-in. */
async function deskSession() {
  const res = await fetch('/api/voice/sessions', { method: 'POST', headers: { 'content-type': 'application/json', ...staffHeaders() }, body: JSON.stringify({ role: 'desk' }), cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Could not open the line (${res.status}).`), { code: data.code, status: res.status });
  return data;
}

function setLine(patch) {
  Object.assign(state.voice, patch);
  if (state.data && !$('app').hidden) {
    drawRail();
    ringIfNew();
    hooks.rerender();
  }
}

/** Open the live line. Call it from a click: the microphone and the sound need one. */
async function connectLine() {
  line.wanted = true;
  unlockSound();
  if (line.conn || state.voice.status === 'connecting') return;
  if (!window.CarfixVoice) return setLine({ status: 'error', note: 'The live line could not load. Reload the page.' });
  setLine({ status: 'connecting', note: '' });
  try {
    const conn = await window.CarfixVoice.connect({
      session: deskSession,
      role: 'desk',
      lang: 'en',
      on: {
        ready: () => setLine({ status: 'online', note: state.voice.note }),
        offer: (m) => setLine({ offer: m }),
        queue: (m) => {
          // The offer is gone once nobody waits on that ticket any more.
          const o = state.voice.offer;
          if (o && !(m.tickets || []).some((t) => t.ticketId === o.ticketId && t.state === 'waiting')) setLine({ offer: null });
        },
        connected: (m) => setLine({ onCall: { ticketId: m.ticketId || (state.voice.onCall && state.voice.onCall.ticketId), callId: (state.voice.onCall && state.voice.onCall.callId) || null, at: Date.now() }, offer: null, words: [] }),
        partial: (m) => showWords(m, false),
        final: (m) => showWords(m, true),
        callEnded: (m) => {
          setLine({ onCall: null, words: [] });
          toast(m.reason === 'caller_left' ? 'The caller hung up.' : 'Call ended.');
          refresh();
        },
        error: (err) => {
          if (err.code === 'no_microphone') setLine({ note: 'No microphone: you can see callers on hold but not talk to them. Check the browser’s microphone setting.' });
          else if (err.fatal) setLine({ note: err.message || 'The live line dropped.' });
        },
        ended: (e) => {
          line.conn = null;
          const note = e.reason === 'replaced' ? 'Opened in another tab: the live line is there now.' : state.voice.note;
          setLine({ status: 'off', offer: null, onCall: null, note });
        },
      },
    });
    line.conn = conn;
    if (!line.wanted) hangUpLine();
  } catch (err) {
    line.conn = null;
    setLine({ status: 'error', note: err.status === 401 || err.status === 403 ? 'Sign in again to take calls.' : err.message || 'The live line could not open.' });
  }
}

function hangUpLine() {
  line.wanted = false;
  const conn = line.conn;
  line.conn = null;
  if (conn) conn.hangUp().catch(() => {});
  Object.assign(state.voice, { status: 'off', offer: null, onCall: null, words: [] });
}

/** The caller's words while you are on the line with them: each turn replaces its own line. */
function showWords(m, final) {
  const words = state.voice.words.filter((w) => w.turnSeq !== m.turnSeq);
  words.push({ turnSeq: m.turnSeq, text: m.text, final });
  state.voice.words = words.slice(-12);
  const box = document.getElementById('line-words');
  if (box) box.replaceChildren(...state.voice.words.map((w) => h('span', { class: `bubble caller ${w.final ? '' : 'partial'}`.trim() }, w.text)));
}

hooks.voiceConnect = connectLine;
/** Take a caller waiting on hold: true if the line could try. */
hooks.voiceAccept = (ticketId, callId) => {
  if (!line.conn || state.voice.status !== 'online') return false;
  try {
    line.conn.accept(ticketId);
  } catch {
    return false;
  }
  Object.assign(state.voice, { onCall: { ticketId, callId, at: Date.now() }, offer: null, words: [] });
  return true;
};
hooks.voiceEnd = () => {
  if (line.conn && state.voice.onCall) line.conn.end(state.voice.onCall.ticketId);
};
hooks.voiceMute = () => {
  if (!line.conn) return;
  line.conn.mute();
  setLine({ muted: Boolean(line.conn.muted) });
};

/** The rail card: is the live line open, and a button to open it (a click starts the sound). */
function lineCard() {
  const v = state.voice;
  const self = me();
  if (!self || self.state === 'away') return null;
  if (v.onCall) return h('div', { class: 'card line-card on' }, h('span', { class: 'label' }, 'Live line'), h('b', {}, 'On the line with a caller'), h('a', { href: v.onCall.callId ? `#call/${encodeURIComponent(v.onCall.callId)}` : '#needs', class: 'ins-link' }, 'Open the call'));
  if (v.status === 'online') return h('div', { class: 'card line-card ok' }, h('span', { class: 'label' }, 'Live line'), h('b', {}, h('span', { class: 'presence free' }), ' Taking callers on hold'), v.note ? h('small', {}, v.note) : null);
  return h(
    'div',
    { class: 'card line-card' },
    h('span', { class: 'label' }, 'Live line'),
    h('b', {}, v.status === 'connecting' ? 'Connecting…' : 'Not taking callers on hold'),
    v.note ? h('small', {}, v.note) : h('small', {}, 'Go online to talk to callers waiting for a person.'),
    v.status === 'connecting' ? null : btn('Go online for calls', { size: 'sm', icon: 'headset', on: connectLine }),
  );
}

/* ---------- start ---------- */

if (signedIn()) {
  staffResume(() => showSignIn('Please sign in again.'));
  startApp();
} else showSignIn();
