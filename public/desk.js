/*
  CarFix service desk: the frame around every page.

  Sign in as yourself -> the rail on the left (pages, counts, the assistant
  today, your status) -> the page from the address (#needs, #call/<id>,
  #live, #bookings, #notserv, #calls, #analytics, #ai, #team).

  The server only says "something changed" (server-sent events); the desk
  then fetches /api/desk again. It also refreshes every 10 seconds in case
  the live link drops. A handed-over call that rings you plays a short tone.
*/

import { $, h, icon, api, state, saveSignIn, pages, hooks, go, me, waiting, ringsMe, needsMechanic, avatar, presence, btn, toast, sinceText, STATE_TEXT, isToday, inr, callerName, drawer } from './desk/core.js';
import './desk/needs.js';
import './desk/ops.js';
import './desk/insights.js';

const POLL_MS = 10_000;
const NAV = [
  [
    { id: 'needs', text: 'Needs you', icon: 'headset' },
    { id: 'live', text: 'Live calls', icon: 'phone' },
    { id: 'bookings', text: 'Bookings', icon: 'cal' },
    { id: 'notserv', text: 'Not serviceable', icon: 'pinOff' },
    { id: 'calls', text: 'All calls', icon: 'history' },
  ],
  [
    { id: 'analytics', text: 'Analytics', icon: 'chart' },
    { id: 'ai', text: 'AI and cost', icon: 'chip' },
  ],
  [{ id: 'team', text: 'Team', icon: 'users' }],
];
const HEADS = ['', 'Insights', 'People'];
const PAGE_OF = { call: 'needs' }; // which rail item a page belongs to

/* ---------- signing in ---------- */

const signin = { people: [], passcode: true, pick: null, available: true, busy: false, error: '' };

async function showSignIn(message = '') {
  $('app').hidden = true;
  $('signin').hidden = false;
  stopLive();
  if (!signin.people.length) {
    try {
      const r = await api('/api/desk/people');
      signin.people = r.people;
      signin.passcode = r.passcode;
    } catch (err) {
      signin.error = err.message;
    }
  }
  if (message) signin.error = message;
  if (!signin.pick && state.me) signin.pick = state.me.id;
  drawSignIn();
}

function drawSignIn() {
  const chosen = signin.people.find((p) => p.id === signin.pick);
  const pass = h('input', { class: 'input', type: 'password', id: 'pass', inputmode: 'numeric', autocomplete: 'current-password', maxlength: 64, required: signin.passcode });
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
  const callLangs = chosen ? chosen.speaks.filter((l) => ['English', 'Hindi', 'Kannada', 'Tamil', 'Telugu'].includes(l)) : [];
  const form = h(
    'form',
    { class: 'card signin-card', on: { submit: (e) => doSignIn(e, pass.value) } },
    h('span', { class: 'mark' }, icon('car', 24)),
    h('div', {}, h('h1', { text: 'Who’s on the desk?' }), h('p', { class: 'sub' }, 'Sign in as yourself. Calls ring for you, and the team sees who took what.')),
    h(
      'div',
      { class: 'people-pick', role: 'group', 'aria-label': 'Your name' },
      signin.people.map((p) =>
        h(
          'button',
          {
            type: 'button',
            'aria-pressed': String(p.id === signin.pick),
            on: {
              click: () => {
                signin.pick = p.id;
                signin.error = '';
                drawSignIn();
                $('pass')?.focus();
              },
            },
          },
          avatar(p, 40),
          p.name,
        ),
      ),
    ),
    signin.passcode ? h('label', { class: 'field' }, h('span', {}, 'Team passcode'), pass) : null,
    h(
      'div',
      { class: 'switch-row' },
      h('span', {}, h('b', {}, 'Start as Available'), h('small', {}, callLangs.length ? `Calls in ${listText(callLangs)} can ring for you.` : 'Calls in your languages can ring for you.')),
      sw,
    ),
    signin.error ? h('p', { class: 'form-error', role: 'alert' }, signin.error) : null,
    btn(signin.busy ? 'Opening…' : 'Open the desk', { type: 'submit', size: 'lg', extra: 'block', disabled: signin.busy || !signin.pick }),
    h('p', { class: 'muted', style: { 'font-size': '14px' } }, 'Not on the list? Ask your desk lead to add you.'),
  );
  $('signin').replaceChildren(form);
}

const listText = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`);

async function doSignIn(e, passcode) {
  e.preventDefault();
  if (!signin.pick || signin.busy) return;
  signin.busy = true;
  signin.error = '';
  drawSignIn();
  unlockSound();
  try {
    const r = await api('/api/desk/signin', { person: signin.pick, passcode, available: signin.available });
    saveSignIn(r.pass, r.person);
    signin.busy = false;
    startApp();
  } catch (err) {
    signin.busy = false;
    signin.error = err.message;
    drawSignIn();
  }
}

hooks.signedOut = () => {
  saveSignIn('', state.me);
  showSignIn('Please sign in again.');
};

async function signOut() {
  try {
    await api('/api/desk/signout', {});
  } catch {
    /* signed out either way */
  }
  saveSignIn('', state.me);
  state.data = null;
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
  live.es = new EventSource(`/api/desk/events?desk=${encodeURIComponent(state.pass)}`);
  live.es.onopen = () => {
    state.streamOpen = true;
  };
  live.es.onmessage = () => {
    clearTimeout(live.debounce);
    live.debounce = setTimeout(refresh, 250);
  };
  live.es.onerror = () => {
    state.streamOpen = false;
  };
}

async function refresh() {
  if (!state.pass) return;
  if (live.inflight) {
    live.again = true;
    return;
  }
  live.inflight = true;
  try {
    state.data = await api('/api/desk');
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
  const id = pages.has(parts[0]) ? parts[0] : 'needs';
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
    needs: wait.length + needsMechanic().length,
    needsRed: wait.some((c) => ringsMe(c) || c.handoffReason === 'emergency' || c.route.stage === 'overdue'),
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
    if (HEADS[gi]) nav.append(h('span', { class: 'label' }, HEADS[gi]));
    for (const item of group) {
      const current = (PAGE_OF[state.route.page] || state.route.page) === item.id;
      let count = null;
      if (item.id === 'needs') count = n.needs ? h('span', { class: `badge ${n.needsRed ? 'red' : ''} ${n.ringing ? 'ring' : ''}`.trim() }, String(n.needs)) : h('span', { class: 'count' }, '0');
      else if (item.id === 'live') count = h('span', { class: 'count' }, n.live ? h('span', { class: 'dot' }) : null, String(n.live));
      else if (item.id === 'team') count = h('span', { class: 'team-dots' }, people.slice(0, 3).map((p) => avatar(p, 24)));
      else if (n[item.id] != null) count = h('span', { class: 'count' }, String(n[item.id]));
      nav.append(h('a', { href: `#${item.id}`, 'aria-current': current ? 'page' : null }, icon(item.icon, 19), h('span', { class: 'text' }, item.text), count));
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
  $('rail').replaceChildren(
    h('div', { class: 'brand' }, h('span', { class: 'mark sm' }, icon('car', 19)), h('span', {}, h('b', {}, 'CarFix'), h('span', {}, 'Service desk'))),
    nav,
    todayCard,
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
  const mine = waiting().filter((c) => ringsMe(c));
  let fresh = false;
  for (const c of mine) {
    const key = `${c.callId}|${c.route.stage}`;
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

/* ---------- start ---------- */

if (state.pass) startApp();
else showSignIn();
