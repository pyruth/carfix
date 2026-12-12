/*
  The customer app: sign up once, call, and look after the booking.

    speak  ->  listen  ->  (transcribe)  ->  think  ->  speak ...

  The server decides what to say. This file plays it, listens for the reply,
  and keeps the phone's screens in step: the booking after the call (exact
  spot, time, the mechanic's final price) and reminder calls that ring the app.
*/

import { CloudVoice, BrowserVoice, browserCanListen } from './voice.js';
import { renderBookingList, renderBooking, openTimeSheet } from './bookings-view.js';

const $ = (id) => document.getElementById(id);
const phone = $('phone');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const TOKEN_KEY = 'carfix-customer';
function readSaved(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
const readToken = () => readSaved(TOKEN_KEY);

async function api(path, { method = 'GET', body, raw = false, headers = {} } = {}) {
  const res = await fetch(path, {
    method,
    headers: {
      ...(body && !raw ? { 'content-type': 'application/json' } : {}),
      ...(state.token ? { 'x-customer-token': state.token } : {}),
      ...headers,
    },
    body: raw ? body : body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.code === 'signed_out') signOut();
  if (!res.ok) {
    throw Object.assign(new Error(data.error || `The server answered ${res.status}.`), {
      status: res.status,
      code: data.code,
      reason: data.reason,
    });
  }
  return data;
}

/* ---------- state ---------- */

const state = {
  cfg: null,
  lang: readSaved('carfix-lang') || 'en', // the language of the last call
  startLang: 'en',
  locale: 'en-IN',
  callId: null,
  phase: 'idle',
  callToken: 0, // changes when a call starts or ends
  turnToken: 0, // changes each time the caller's turn is sent
  voice: null, // CloudVoice or BrowserVoice
  synth: null, // a BrowserVoice used only to speak, if cloud audio fails
  listenMode: 'typing', // cloud | browser | typing
  speakMode: 'none', // cloud | browser | none
  token: readToken(),
  customer: null,
  bookings: [],
  openBookingId: null,
  bookingSignature: '',
  callsSignature: '',
  seenStatus: new Map(), // booking id -> status, to tell the customer what changed
  unread: 0,
  ring: null, // a reminder call ringing: { id, bookingId, label }
  handledRings: new Set(), // rings answered or declined here, so a refresh never brings them back
  ringId: null, // the reminder call being answered
  events: null,
  callKind: 'booking',
  startedAt: 0,
  timer: null,
  sttErrors: 0,
  quietTurns: 0, // listens in a row that heard nothing useful
  voiceNoticeShown: false,
  skipReply: false,
  lastSaid: '',
  transferTimer: null,
  poll: null,
  bannerTimer: null,
};

/* ---------- small UI helpers ---------- */

function notice(text) {
  $('notice').textContent = text || '';
  $('notice').hidden = !text;
  if (text) popup(text);
}

/** Every warning also pops up, once per message, so nobody misses a limit. */
const popupsShown = new Set();
function popup(text, title = 'Heads up') {
  if (!text || popupsShown.has(text)) return;
  popupsShown.add(text);
  const box = $('popup');
  $('popupTitle').textContent = title;
  $('popupText').textContent = text;
  if (!box.open) box.showModal();
}
$('popupOk').addEventListener('click', () => $('popup').close());

function setScreen(screen) {
  phone.dataset.screen = screen;
  $('tabCall').classList.toggle('active', screen === 'call' || screen === 'home');
  $('tabBookings').classList.toggle('active', screen === 'bookings' || screen === 'booking');
  if (screen === 'bookings' || screen === 'booking') {
    state.unread = 0;
    updateBadges();
    $('banner').hidden = true;
  }
  if (screen !== 'booking') state.openBookingId = null;
}

/** Where "back" or the Call tab goes: the live call if there is one, else home. */
const homeOrCall = () => setScreen(state.callId && !['ended', 'idle'].includes(state.phase) ? 'call' : 'home');

const PHASE_TEXT = {
  idle: ['', ''],
  connecting: ['Connecting…', ''],
  speaking: ['Speaking', 'Tap the circle to skip'],
  listening: ['Listening…', 'Speak now'],
  hearing: ['Hearing you…', 'Pause, or tap the circle, when you are done'],
  transcribing: ['Got it', 'Reading what you said'],
  thinking: ['Thinking…', ''],
  paused: ['Tap to speak', 'Tap the circle when you are ready'],
  transfer: ['On hold for the team', ''],
  connected: ['With the CarFix team', ''],
  ended: ['Call ended', ''],
};

function setPhase(phase) {
  state.phase = phase;
  phone.dataset.phase = phase;
  let [title, hint] = PHASE_TEXT[phase] || ['', ''];
  if (phase === 'listening' && state.listenMode === 'typing') [title, hint] = ['Your turn', 'Type your reply below'];
  if (phase === 'speaking' && state.speakMode === 'none') hint = '';
  $('callState').innerHTML = title ? `${title}${hint ? `<small>${hint}</small>` : ''}` : '';
}

function addLine(kind, text, lang) {
  const li = document.createElement('li');
  li.className = kind;
  li.textContent = text;
  if (lang) li.lang = lang;
  $('captions').append(li);
  li.scrollIntoView({ block: 'end', behavior: reducedMotion ? 'auto' : 'smooth' });
  return li;
}

function showTyping() {
  hideTyping();
  const li = document.createElement('li');
  li.className = 'typing';
  li.id = 'typingDots';
  li.innerHTML = '<i></i><i></i><i></i>';
  li.setAttribute('aria-label', 'Thinking');
  $('captions').append(li);
  li.scrollIntoView({ block: 'end' });
}

function hideTyping() {
  $('typingDots')?.remove();
}

function openKeyboard(open) {
  $('typeForm').hidden = !open;
  $('keyboardBtn').setAttribute('aria-pressed', String(open));
  if (open) $('typeInput').focus({ preventScroll: true });
}

function startTimer() {
  state.startedAt = Date.now();
  clearInterval(state.timer);
  const tick = () => {
    const s = Math.floor((Date.now() - state.startedAt) / 1000);
    $('timer').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };
  tick();
  state.timer = setInterval(tick, 1000);
}

function stopTimer() {
  clearInterval(state.timer);
}

function languageName(id) {
  return state.cfg.languages.find((l) => l.id === id)?.name || id;
}

function setLangChip(lang) {
  const chip = $('langChip');
  const switched = lang !== state.startLang;
  chip.innerHTML = '';
  chip.append(languageName(lang));
  if (switched && state.cfg.speech === 'sarvam') {
    const auto = document.createElement('span');
    auto.className = 'auto';
    auto.textContent = 'detected';
    chip.append(auto);
  }
  chip.classList.toggle('switched', switched);
}

/* ---------- the booking, after the call ---------- */

function updateBadges() {
  for (const id of ['tabBadge', 'ctlBadge']) {
    $(id).hidden = state.unread === 0;
    $(id).textContent = String(state.unread);
  }
  $('homeBookings').hidden = state.bookings.length === 0;
}

function showBanner(title, body, onOpen) {
  $('bannerTitle').textContent = title;
  $('bannerBody').textContent = body;
  const banner = $('banner');
  banner.onclick = () => {
    banner.hidden = true;
    onOpen?.();
  };
  banner.hidden = true;
  void banner.offsetWidth; // replay the drop-in animation
  banner.hidden = false;
  clearTimeout(state.bannerTimer);
  state.bannerTimer = setTimeout(() => (banner.hidden = true), 5000);
}

// What the customer is told when a booking moves on without them.
const CHANGE_NEWS = {
  on_the_way: (b) => [`${b.mechanic?.firstName || 'Your mechanic'} is on the way`, `${b.car} · ${b.area || b.city}`],
  arrived: (b) => [`${b.mechanic?.firstName || 'Your mechanic'} has arrived`, 'The final price comes here before any work.'],
  quoted: (b) => ['Final price ready', `₹${new Intl.NumberFormat('en-IN').format(b.finalQuote?.total || 0)}: approve it to start the work.`],
  done: () => ['Job done', 'Thank you for using CarFix.'],
  cancelled: () => ['Visit cancelled', 'Call us any time you need us.'],
};

const BEFORE_ARRIVAL = ['booked', 'confirmed', 'on_the_way'];

function upcoming(b) {
  return !['done', 'cancelled', 'declined'].includes(b.status);
}

/** Fetch the customer's bookings and redraw whatever is showing them. */
async function loadBookings({ quiet = false } = {}) {
  if (!state.token) return;
  let data;
  try {
    data = await api('/api/me');
  } catch {
    return;
  }
  state.customer = data.customer;
  state.bookings = data.bookings;
  showCustomer();
  showCalls(data.calls || []);
  // A reminder already ringing when the app opened, or one that ended unseen.
  if (data.ring && !state.ring && !state.handledRings.has(data.ring.id)) ringing(data.ring);
  else if (!data.ring && state.ring) stopRinging();
  const signature = JSON.stringify(data.bookings);
  if (signature === state.bookingSignature) return;
  state.bookingSignature = signature;

  for (const b of data.bookings) {
    const before = state.seenStatus.get(b.id);
    state.seenStatus.set(b.id, b.status);
    if (quiet || !before || before === b.status || !CHANGE_NEWS[b.status]) continue;
    if (phone.dataset.screen === 'booking' && state.openBookingId === b.id) continue;
    const [title, body] = CHANGE_NEWS[b.status](b);
    state.unread += 1;
    showBanner(title, body, () => openBooking(b.id));
  }
  updateBadges();
  renderBookingList($('bookingList'), data.bookings, openBooking);
  $('bookingsEmpty').hidden = data.bookings.length > 0;
  showNextVisit();
  if (state.openBookingId) drawBooking();
}

const CALL_END = { booked: 'Booked', quoted: 'Price given', handoff: 'Passed to our team', not_served: 'Not in our area yet', abandoned: 'Call cut off', ended: 'Ended', done: 'Done', in_progress: 'On the call' };

/** Past calls, from any phone signed in with this number. */
function showCalls(calls) {
  const signature = JSON.stringify(calls);
  if (signature === state.callsSignature) return;
  state.callsSignature = signature;
  const list = $('callList');
  list.textContent = '';
  $('callsTitle').hidden = !calls.length;
  const when = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
  for (const c of calls) {
    const li = document.createElement('li');
    li.className = 'call-item';
    const top = document.createElement('span');
    top.className = 'call-when';
    const mins = c.durationSec ? ` · ${Math.max(1, Math.round(c.durationSec / 60))} min` : '';
    top.textContent = `${c.startedAt ? when.format(new Date(c.startedAt)) : ''}${mins}${c.kind === 'reminder' ? ' · reminder' : ''}`;
    const what = document.createElement('b');
    what.textContent = cap(c.summary) || 'Call';
    const end = document.createElement('span');
    end.className = 'call-end';
    end.textContent = [CALL_END[c.status] || cap(String(c.status || '').replace(/_/g, ' ')), c.bookingId].filter(Boolean).join(' · ');
    li.append(top, what, end);
    if (c.bookingId && state.bookings.some((b) => b.id === c.bookingId)) {
      li.classList.add('linked');
      li.tabIndex = 0;
      li.setAttribute('role', 'button');
      li.onclick = () => openBooking(c.bookingId);
      li.onkeydown = (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), openBooking(c.bookingId));
    }
    list.append(li);
  }
}

function showNextVisit() {
  const next = state.bookings.filter(upcoming).sort((a, b) => a.slot.startsAt - b.slot.startsAt)[0];
  const card = $('nextVisit');
  card.hidden = !next;
  if (!next) return;
  card.textContent = '';
  const label = document.createElement('span');
  label.className = 'nv-label';
  label.textContent = next.status === 'quoted' ? 'Final price waiting for you' : 'Your next visit';
  const when = document.createElement('b');
  when.textContent = cap(next.slot.label);
  const what = document.createElement('span');
  what.className = 'nv-what';
  const needsSpot = !next.spot && BEFORE_ARRIVAL.includes(next.status);
  what.textContent = `${cap(next.jobs.join(' + '))}${next.mechanic ? ` · ${next.mechanic.firstName}` : ''}${needsSpot ? ' · add the exact spot' : ''}`;
  card.append(label, when, what);
  card.classList.toggle('alert', next.status === 'quoted' || needsSpot);
  card.onclick = () => openBooking(next.id);
}

const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

function openBooking(id) {
  state.openBookingId = id;
  setScreen('booking');
  state.openBookingId = id;
  const b = state.bookings.find((x) => x.id === id);
  drawBooking({ focusSpot: Boolean(b && !b.spot && BEFORE_ARRIVAL.includes(b.status)) });
}

function drawBooking({ focusSpot = false } = {}) {
  const b = state.bookings.find((x) => x.id === state.openBookingId);
  if (!b) return;
  $('bookingTitle').textContent = `Booking ${b.id}`;
  $('bookingSub').textContent = b.statusText;
  renderBooking($('bookingBody'), b, {
    focusSpot,
    visitFee: state.cfg.visitFee,
    changeTime: () =>
      openTimeSheet($('timeSheet'), b, {
        load: (from, days) => api(`/api/me/bookings/${b.id}/times?from=${from || ''}&days=${days}`),
        save: (date, startHour) => bookingAction(b.id, 'time', { date, startHour }),
      }),
    saveSpot: (spot) => bookingAction(b.id, 'spot', spot),
    cancel: () => bookingAction(b.id, 'cancel'),
    decide: (decision) => bookingAction(b.id, 'decision', { decision }),
  });
}

/** One change to a booking; the redraw follows from the fresh list. */
async function bookingAction(id, what, body = {}) {
  const result = await api(`/api/me/bookings/${id}/${what}`, { method: 'POST', body });
  const i = state.bookings.findIndex((b) => b.id === id);
  if (i >= 0) state.bookings[i] = result.booking;
  state.seenStatus.set(id, result.booking.status);
  drawBooking();
  loadBookings({ quiet: true });
  return result.booking;
}

/* ---------- the account: number and city, once ---------- */

function showCustomer() {
  const c = state.customer;
  if (!c) return;
  const where = c.cityName || c.otherCity;
  $('hello').textContent = c.name ? `Hi ${c.name}${where ? ` · ${where}` : ''}` : where ? `Doorstep car repair · ${where}` : 'Doorstep car repair';
  $('bookingsWho').textContent = c.phone ? `+91 ${c.phone.slice(0, 5)} ${c.phone.slice(5)}` : 'On this phone';
  const notServed = $('notServed');
  notServed.hidden = !(c.otherCity && !c.city);
  if (c.otherCity && !c.city) {
    notServed.textContent = `We are not in ${c.otherCity} yet, but we are expanding. We have saved your details and will message you when we start there. In an emergency, call anyway: we connect you to a person.`;
  }
}

function buildCities() {
  const select = $('suCity');
  select.textContent = '';
  const first = new Option('Pick your city', '');
  first.disabled = true;
  first.selected = true;
  select.append(first, ...state.cfg.cities.map((c) => new Option(c.name, c.id)), new Option('Another city', 'other'));
  select.addEventListener('change', () => {
    $('suOtherWrap').hidden = select.value !== 'other';
    if (select.value === 'other') $('suOther').focus();
  });
}

async function signUp(withNumber) {
  const error = $('suError');
  error.hidden = true;
  const city = $('suCity').value;
  const body = {
    phone: withNumber ? $('suPhone').value.trim() : '',
    name: $('suName').value.trim(),
    city: city === 'other' ? '' : city,
    otherCity: city === 'other' ? $('suOther').value.trim() : '',
  };
  const problem = withNumber && !body.phone ? 'Enter your mobile number, or continue without one.' : !city ? 'Pick your city.' : city === 'other' && !body.otherCity ? 'Type your city.' : null;
  if (problem) {
    error.textContent = problem;
    error.hidden = false;
    return;
  }
  $('suGo').disabled = true;
  try {
    const result = await api('/api/me', { method: 'POST', body });
    state.token = result.token;
    try {
      localStorage.setItem(TOKEN_KEY, result.token);
    } catch {
      /* private mode: this visit only */
    }
    state.customer = result.customer;
    showCustomer();
    connectEvents();
    await loadBookings({ quiet: true });
    setScreen('home');
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  } finally {
    $('suGo').disabled = false;
  }
}

function signOut() {
  if (!state.token && !state.customer) return;
  state.token = null;
  state.customer = null;
  state.bookings = [];
  state.bookingSignature = '';
  state.callsSignature = '';
  showCalls([]);
  state.seenStatus.clear();
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* nothing stored */
  }
  state.events?.close();
  state.events = null;
  if (!['ended', 'idle'].includes(state.phase)) hangUp();
  setScreen('signup');
}

/* ---------- live updates and reminder calls ---------- */

function connectEvents() {
  state.events?.close();
  if (!state.token || !window.EventSource) return;
  const events = new EventSource(`/api/me/events?token=${encodeURIComponent(state.token)}`);
  events.onmessage = (e) => {
    let event;
    try {
      event = JSON.parse(e.data);
    } catch {
      return;
    }
    if (event.type === 'ring') return ringing(event);
    if (event.type === 'ring_end' && state.ring && state.ring.id === event.id) return stopRinging();
    if (event.type === 'booking') {
      clearTimeout(state.reloadTimer);
      state.reloadTimer = setTimeout(() => loadBookings(), 200);
    }
  };
  state.events = events;
}

function ringing(event) {
  // Busy on another call: it shows as missed, and the booking stays as it is.
  if (state.callId && !['ended', 'idle'].includes(state.phase)) return;
  state.ring = event;
  state.ringReturn = phone.dataset.screen;
  $('ringWhen').textContent = cap(event.label || '');
  setScreen('ring');
  if (navigator.vibrate) navigator.vibrate([400, 200, 400]);
}

function stopRinging() {
  if (phone.dataset.screen === 'ring') setScreen(state.ringReturn && state.ringReturn !== 'ring' ? state.ringReturn : 'home');
  state.ring = null;
}

function declineRing() {
  const ring = state.ring;
  if (ring) state.handledRings.add(ring.id);
  stopRinging();
  if (ring) api(`/api/me/rings/${encodeURIComponent(ring.id)}/decline`, { method: 'POST' }).catch(() => {});
}

function answerRing() {
  const ring = state.ring;
  state.ring = null;
  if (!ring) return;
  state.handledRings.add(ring.id);
  startCall({ ringId: ring.id });
}

/* ---------- the voice orb ---------- */

const ORB_COLORS = {
  speaking: [242, 194, 48],
  listening: [226, 231, 236],
  hearing: [52, 199, 123],
  transcribing: [120, 160, 230],
  thinking: [120, 160, 230],
  connecting: [120, 132, 145],
  paused: [226, 231, 236],
  transfer: [120, 160, 230],
  connected: [52, 199, 123],
  ended: [70, 78, 88],
  idle: [70, 78, 88],
};

function startOrb() {
  const canvas = $('orbCanvas');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const size = 180;
  canvas.width = size * dpr;
  canvas.height = size * dpr;
  const g = canvas.getContext('2d');
  g.scale(dpr, dpr);
  let level = 0;
  let color = [...ORB_COLORS.idle];

  const frame = (now) => {
    requestAnimationFrame(frame);
    if (phone.dataset.screen !== 'call') return;
    const t = now / 1000;
    const target = ORB_COLORS[state.phase] || ORB_COLORS.idle;
    color = color.map((c, i) => c + (target[i] - c) * 0.08);
    const raw = state.voice && ['speaking', 'listening', 'hearing'].includes(state.phase) ? state.voice.level() : 0;
    level += (raw - level) * 0.25;

    const cx = size / 2;
    const cy = size / 2;
    const base = 52 + level * 16;
    const rgb = color.map(Math.round).join(',');
    g.clearRect(0, 0, size, size);

    // soft glow
    const glow = g.createRadialGradient(cx, cy, base * 0.6, cx, cy, base * 1.7);
    glow.addColorStop(0, `rgba(${rgb},${0.22 + level * 0.3})`);
    glow.addColorStop(1, `rgba(${rgb},0)`);
    g.fillStyle = glow;
    g.fillRect(0, 0, size, size);

    // the living blob
    g.beginPath();
    const wobble = reducedMotion ? 0 : 0.05 + level * 0.18;
    for (let i = 0; i <= 96; i++) {
      const a = (i / 96) * Math.PI * 2;
      const r =
        base *
        (1 +
          wobble * (0.5 * Math.sin(3 * a + t * 1.6) + 0.3 * Math.sin(5 * a - t * 2.3) + 0.2 * Math.sin(7 * a + t * 3.1)));
      const x = cx + r * Math.cos(a);
      const y = cy + r * Math.sin(a);
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    const fill = g.createRadialGradient(cx - base * 0.35, cy - base * 0.4, base * 0.1, cx, cy, base * 1.1);
    fill.addColorStop(0, `rgba(255,255,255,0.9)`);
    fill.addColorStop(0.35, `rgba(${rgb},0.95)`);
    fill.addColorStop(1, `rgba(${rgb},0.75)`);
    g.fillStyle = fill;
    g.fill();

    // a turning ring while thinking
    if (['thinking', 'transcribing', 'connecting', 'transfer'].includes(state.phase) && !reducedMotion) {
      g.beginPath();
      g.strokeStyle = `rgba(${rgb},0.9)`;
      g.lineWidth = 3;
      g.lineCap = 'round';
      const start = t * 3.2;
      g.arc(cx, cy, base + 14, start, start + Math.PI * 0.6);
      g.stroke();
    }
  };
  requestAnimationFrame(frame);
}

/* ---------- the call ---------- */

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readingTime = (text) => Math.min(9000, 1200 + text.length * 45);

function micMessage(err) {
  if (!navigator.mediaDevices) return 'The microphone needs a secure page (https or localhost). You can type your replies.';
  if (err && err.name === 'NotAllowedError') return 'The microphone is blocked. Allow it from the address bar and start a new call, or type your replies.';
  if (err && err.name === 'NotFoundError') return 'No microphone was found. You can type your replies.';
  return 'The microphone could not start. You can type your replies.';
}

const BROWSER_MIC = {
  'not-allowed': 'The microphone is blocked. Allow it from the address bar, or type your replies.',
  'service-not-allowed': 'Speech recognition is blocked in this browser. Type your replies.',
  'audio-capture': 'No microphone was found. Type your replies.',
  network: 'Speech recognition needs an internet connection. Type your replies.',
  'language-not-supported': 'This browser cannot listen in this language. Type your replies.',
};

async function setUpVoice() {
  state.voice = null;
  state.listenMode = 'typing';
  state.speakMode = 'none';
  if (state.cfg.speech === 'sarvam') {
    const v = new CloudVoice();
    try {
      await v.initPlayback();
      state.voice = v;
      state.speakMode = 'cloud';
      await v.initMic();
      state.listenMode = 'cloud';
    } catch (err) {
      notice(micMessage(err));
    }
    return;
  }
  const v = new BrowserVoice();
  await v.start();
  state.voice = v;
  state.speakMode = 'browser';
  if (browserCanListen) state.listenMode = 'browser';
  else notice('This browser cannot listen. Type your replies, or open the page in Chrome or Edge to speak.');
}

const VOICE_NOTICES = {
  daily_limit: "Today's free AI demo calls are used up, so this call uses your browser's voice and built-in understanding. Everything still works.",
  credits_used: "Our AI voice credits are used up for today, so the call has switched to your browser's voice. Everything still works.",
  call_limit: "This call has used its 2 minutes of AI listening, so it has switched to your browser's voice for the rest of the call.",
  visitor_limit: "You have used today's AI demo calls from this device, so this call uses your browser's voice and built-in understanding. Everything still works.",
};

/** Move to the browser's voice and tell the caller why, on the phone and under it. */
async function switchToBrowserVoice(reason) {
  if (state.speakMode === 'cloud') await useBrowserVoice();
  const text = VOICE_NOTICES[reason] || VOICE_NOTICES.credits_used;
  notice(text);
  if (!state.voiceNoticeShown) addLine('note switch', text);
  state.voiceNoticeShown = true;
  refreshLimits();
}

/** The server may run a call on the browser's voice (for example when the daily AI limit is reached). */
async function useBrowserVoice() {
  if (state.voice) state.voice.stop();
  const v = new BrowserVoice();
  await v.start();
  state.voice = v;
  state.speakMode = 'browser';
  state.listenMode = browserCanListen ? 'browser' : 'typing';
}

function resetCallScreen() {
  $('captions').textContent = '';
  $('endedCard').hidden = true;
  $('endedBooking').hidden = true;
  $('transferCard').hidden = true;
  $('timer').textContent = '00:00';
  openKeyboard(false);
  notice('');
  stopPolling();
  state.sttErrors = 0;
  state.quietTurns = 0;
  state.lastSaid = '';
  state.voiceNoticeShown = false;
  popupsShown.clear();
}

function stopPolling() {
  clearInterval(state.poll);
  state.poll = null;
}

async function startCall({ ringId = null } = {}) {
  const token = ++state.callToken;
  state.turnToken += 1;
  if (state.voice) state.voice.stop();
  state.callId = null;
  resetCallScreen();
  state.startLang = state.lang;
  setLangChip(state.lang);
  setScreen('call');
  setPhase('connecting');
  startTimer();

  await setUpVoice(); // inside the click, so the browser allows audio and the microphone
  if (token !== state.callToken) return;
  if (state.listenMode === 'typing') openKeyboard(true);

  try {
    const reply = await api('/api/call/start', { method: 'POST', body: { lang: state.lang, ringId } });
    if (token !== state.callToken) return;
    state.callId = reply.callId;
    state.callKind = reply.agent.kind;
    await deliver(reply, token);
  } catch (err) {
    if (token === state.callToken) fail(err);
  }
}

async function speak(reply, isCurrent) {
  if (state.speakMode === 'cloud' && reply.speech === 'sarvam' && reply.replyN) {
    const base = `/api/call/speech?callId=${encodeURIComponent(reply.callId)}&n=${reply.replyN}`;
    const parts = Math.max(1, reply.speechParts || 1);
    const load = (i) => {
      const p = CloudVoice.load(`${base}&part=${i}`);
      p.catch(() => {}); // a sentence we never reach must not raise an error
      return p;
    };
    state.skipReply = false;
    try {
      let next = load(0);
      for (let i = 0; i < parts; i++) {
        const current = next;
        next = i + 1 < parts ? load(i + 1) : null; // the next sentence loads while this one plays
        if (!isCurrent() || state.skipReply) return;
        await state.voice.play(current);
      }
      return;
    } catch (err) {
      if (!isCurrent()) return;
      if (err && err.status === 409) {
        await switchToBrowserVoice(err.reason);
        if (await state.voice.speak(reply.say, reply.locale, isCurrent)) return;
      }
      // Cloud voice failed for this reply: try the browser's voice instead.
      state.synth = state.synth || new BrowserVoice();
      if (await state.synth.speak(reply.say, reply.locale, isCurrent)) return;
    }
  } else if (state.speakMode === 'browser') {
    if (await state.voice.speak(reply.say, reply.locale, isCurrent)) return;
    notice('This device has no voice for this language, so replies are shown as text. Listening still works.');
  }
  if (isCurrent()) await wait(readingTime(reply.say));
}

/** Show and speak one reply, then listen or finish. */
async function deliver(reply, token) {
  const turn = state.turnToken;
  const isCurrent = () => token === state.callToken && turn === state.turnToken;
  hideTyping();
  state.locale = reply.locale;
  setLangChip(reply.lang);
  if (reply.speech !== 'sarvam' && state.speakMode === 'cloud') await switchToBrowserVoice(reply.voiceNotice);
  if (reply.say) {
    state.lastSaid = reply.say;
    addLine('assistant', reply.say, reply.lang);
    setPhase('speaking');
    await speak(reply, isCurrent);
  }
  if (!isCurrent()) return;
  if (reply.ended) return finish(reply.agent);
  listen(token);
}

async function listen(token) {
  const turn = state.turnToken;
  const isCurrent = () => token === state.callToken && turn === state.turnToken;
  setPhase('listening');

  if (state.listenMode === 'typing') {
    openKeyboard(true);
    return;
  }

  if (state.listenMode === 'cloud') {
    const res = await state.voice.record({
      onSpeech: () => isCurrent() && setPhase('hearing'),
      onNoise: () => isCurrent() && setPhase('listening'),
    });
    if (res.cancelled || !isCurrent()) return;
    if (!res.wav) {
      // Silence. Ask once; after that, wait for a tap instead of looping.
      state.quietTurns += 1;
      if (state.quietTurns >= 2) return pauseListening();
      return sendTurn('', { token });
    }
    setPhase('transcribing');
    const pending = addLine('caller pending', '');
    try {
      const out = await api(`/api/call/stt?callId=${encodeURIComponent(state.callId)}`, {
        method: 'POST',
        body: res.wav,
        raw: true,
        headers: { 'content-type': 'audio/wav' },
      });
      if (!isCurrent()) return pending.remove();
      state.sttErrors = 0;
      if (!out.text || isEcho(out.text)) {
        // Sound but no words, or our own voice heard back: not the caller.
        pending.remove();
        state.quietTurns += 1;
        if (state.quietTurns >= 2) return pauseListening();
        return listen(token);
      }
      state.quietTurns = 0;
      pending.textContent = out.text;
      pending.classList.remove('pending');
      if (out.lang) pending.lang = out.lang;
      return sendTurn(out.text, { token, shown: true });
    } catch (err) {
      pending.remove();
      if (!isCurrent()) return;
      if (err.status === 404) return fail(err);
      if (err.code === 'voice_switched') {
        await switchToBrowserVoice(err.reason);
        return listen(token);
      }
      state.sttErrors += 1;
      addLine('note', 'Could not catch that. Please say it again.');
      if (state.sttErrors >= 2) {
        notice('Speech recognition is having trouble right now. You can type your reply.');
        openKeyboard(true);
      }
      return listen(token);
    }
  }

  // The browser's own recognition.
  let pending = null;
  const res = await state.voice.listen(state.locale, {
    onSpeech: () => isCurrent() && setPhase('hearing'),
    onInterim: (text) => {
      if (!isCurrent() || !text) return;
      if (!pending) pending = addLine('caller pending', text);
      else pending.textContent = text;
    },
  });
  if (res.cancelled || !isCurrent()) return pending?.remove();
  if (res.error) {
    pending?.remove();
    state.listenMode = 'typing';
    notice(BROWSER_MIC[res.error] || 'Listening stopped. Type your replies.');
    return listen(token);
  }
  if (pending) {
    if (res.text) {
      pending.textContent = res.text;
      pending.classList.remove('pending');
    } else pending.remove();
  }
  if (!res.text) {
    // Silence. Ask once; after that, wait for a tap instead of looping.
    state.quietTurns += 1;
    if (state.quietTurns >= 2) return pauseListening();
  } else {
    state.quietTurns = 0;
  }
  return sendTurn(res.text, { token, shown: Boolean(pending && res.text) });
}

const plain = (t) => String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** True if what we "heard" is really the end of our own last reply, picked up by the microphone. */
function isEcho(heard) {
  const h = plain(heard);
  const said = plain(state.lastSaid);
  return h.length >= 6 && said.includes(h);
}

/** Stop listening automatically and wait for a tap, so a quiet or noisy room never loops. */
function pauseListening() {
  state.quietTurns = 0;
  setPhase('paused');
}

async function sendTurn(text, { token = state.callToken, shown = false } = {}) {
  if (!state.callId || token !== state.callToken) return;
  state.turnToken += 1;
  state.voice?.cancelRecord?.();
  state.voice?.stopPlayback?.();
  state.synth?.stopPlayback();
  if (!shown) {
    if (text) addLine('caller', text, state.lang);
    else addLine('note', 'No speech heard');
  }
  setPhase('thinking');
  showTyping();
  try {
    const reply = await api('/api/call/turn', { method: 'POST', body: { callId: state.callId, text } });
    if (token !== state.callToken) return;
    await deliver(reply, token);
  } catch (err) {
    if (token === state.callToken) fail(err);
  }
}

const OUTCOME = {
  kept: (a) => ['Visit confirmed', 'Your visit stays as booked. See you then.'],
  moved: () => ['Visit moved', 'The new time is on your booking.'],
  cancelled: () => ['Visit cancelled', 'Call us any time you need us.'],
  none: () => ['Call ended', 'Nothing was changed. Your visit stays as booked.'],
};

const ENDED = {
  booked: (a) => [`Booked · ${a.booking.id}`, `Mechanic ${a.booking.mechanic}, ${a.booking.slot}. Add the exact spot so they find you.`],
  handoff: (a) =>
    a.handoffReason === 'emergency'
      ? ['Connecting you to the team', 'This sounded urgent. The team already has your details.']
      : ['Transferring to the team', 'They already have everything you said.'],
  quoted: () => ['No booking made', 'Call again any time, and we will find a mechanic for you.'],
  not_served: () => ['Not in your city yet', 'We have saved your details and will message you when we start there.'],
  abandoned: () => ['Call ended', 'You hung up before booking.'],
  done: (a) => (OUTCOME[a.outcome] || OUTCOME.none)(a),
};

function showEnded(title, sub) {
  $('endedTitle').textContent = title;
  $('endedSub').textContent = sub;
  $('endedCard').hidden = false;
  // Keep the last thing said visible above the card.
  requestAnimationFrame(() => {
    const captions = $('captions');
    captions.scrollTop = captions.scrollHeight;
  });
}

function finish(agent) {
  openKeyboard(false);
  rememberLanguage(agent.languageId);
  if (state.voice) state.voice.stop(); // release the microphone
  if (agent.status === 'handoff') return showTransfer(agent);
  setPhase('ended');
  stopTimer();
  const [title, sub] = (ENDED[agent.status] || ENDED.abandoned)(agent);
  showEnded(title, sub);
  refreshLimits();
  loadBookings({ quiet: true });
  if (agent.status === 'booked') {
    const button = $('endedBooking');
    button.textContent = 'Add the exact spot';
    button.hidden = false;
    button.onclick = () => openBooking(agent.booking.id);
  } else if (agent.kind === 'reminder' && agent.reminderFor) {
    const button = $('endedBooking');
    button.textContent = 'See the booking';
    button.hidden = false;
    button.onclick = () => openBooking(agent.reminderFor);
  }
}

/* ---------- handing over to a person ---------- */

function showTransfer(agent) {
  setPhase('transfer');
  if (agent.handoffReason === 'turn_limit') {
    popup('This demo call reached its limit of replies, so it is being handed to a person. Start a new call to try again.', 'Call limit reached');
  }
  const urgent = agent.handoffReason === 'emergency';
  const badge = $('transferBadge');
  badge.textContent = urgent ? 'Priority line' : 'Transferring';
  badge.className = `transfer-badge${urgent ? ' urgent' : ''}`;
  $('transferTitle').textContent = `Connecting you to the ${state.cfg.brand} team…`;
  $('transferSub').textContent = urgent
    ? 'If you are on the road, move somewhere safe and switch on your hazard lights. The team can already see what you said.'
    : 'They can already see what you told me, so you will not need to repeat it.';
  const shared = $('transferShared');
  shared.textContent = '';
  const rows = [
    ['What you said', agent.summary || agent.problem],
    ['Car', agent.car && agent.car.name !== 'Not given' ? agent.car.name : null],
    ['Area', agent.area && agent.area.name !== 'Area not given' ? agent.area.name : null],
  ];
  for (const [label, value] of rows) {
    if (!value) continue;
    const li = document.createElement('li');
    const b = document.createElement('b');
    b.textContent = label;
    const span = document.createElement('span');
    span.textContent = value;
    li.append(b, span);
    shared.append(li);
  }
  $('transferShared').hidden = !shared.children.length;
  $('transferEnd').textContent = 'End call';
  $('transferCard').hidden = false;

  // Watch for someone on the desk taking the call; if nobody does, promise a call back.
  stopPolling();
  const callId = agent.callId;
  const started = Date.now();
  state.poll = setInterval(async () => {
    if (state.callId !== callId) return stopPolling();
    if (Date.now() - started > 45000) {
      stopPolling();
      return transferNoAnswer();
    }
    try {
      const result = await api(`/api/call/status?callId=${encodeURIComponent(callId)}`);
      if (result.agent.agentJoinedAt) {
        stopPolling();
        transferJoined();
      }
    } catch {
      /* try again on the next tick */
    }
  }, 2000);
}

function transferJoined() {
  if (state.phase !== 'transfer') return;
  setPhase('connected');
  const badge = $('transferBadge');
  badge.textContent = 'With the team';
  badge.className = 'transfer-badge live';
  $('transferTitle').textContent = `The ${state.cfg.brand} team has your call`;
  const phoneNo = state.customer && state.customer.phone;
  $('transferSub').textContent = phoneNo
    ? `A team member can see everything you said and is calling you on +91 ${phoneNo} now.`
    : 'A team member can see everything you said and is taking it from here.';
}

function transferNoAnswer() {
  if (state.phase !== 'transfer') return;
  stopTimer();
  setPhase('ended');
  $('transferBadge').textContent = 'Saved';
  $('transferBadge').className = 'transfer-badge';
  $('transferTitle').textContent = 'The team will call you back';
  $('transferSub').textContent = 'Everyone is busy right now. They will call you back shortly, and what you said is saved.';
  $('transferEnd').textContent = 'Close';
}

function endTransfer() {
  stopPolling();
  stopTimer();
  $('transferCard').hidden = true;
  setPhase('ended');
  showEnded('Call ended', 'Your details are with the team.');
}

function hangUp() {
  state.callToken += 1;
  state.turnToken += 1;
  hideTyping();
  if (state.voice) state.voice.stop();
  state.synth?.stopPlayback();
  stopTimer();
  openKeyboard(false);
  setPhase('ended');
  showEnded('Call ended', 'You hung up.');
  if (state.callId) api('/api/call/hangup', { method: 'POST', body: { callId: state.callId } }).catch(() => {});
}

function fail(err) {
  if (state.voice) state.voice.stop();
  hideTyping();
  stopTimer();
  setPhase('ended');
  notice(`${err.message || 'Could not reach the server.'} Check that the app is running, then start a new call.`);
  showEnded('Call dropped', 'Something went wrong on the line.');
}

/* ---------- set-up ---------- */

function buildLanguages() {
  const row = $('langs');
  row.textContent = '';
  for (const language of state.cfg.languages) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'lang';
    input.value = language.id;
    input.checked = language.id === state.lang;
    input.addEventListener('change', () => chooseLanguage(language.id));
    const span = document.createElement('span');
    span.lang = language.id;
    span.textContent = language.name;
    label.append(input, span);
    row.append(label);
  }
  chooseLanguage(state.lang);
}

function chooseLanguage(id) {
  const language = state.cfg.languages.find((l) => l.id === id) || state.cfg.languages[0];
  state.lang = language.id;
  state.locale = language.locale;
  $('typeInput').lang = language.id;
}

async function refreshLimits() {
  try {
    state.cfg.limits = (await api('/api/config')).limits;
    showEngines();
  } catch {
    /* keep what we have */
  }
}

function showEngines() {
  const limits = state.cfg.limits || {};
  const usedUp = (s) => s === 'used_up' || s === 'daily_limit';
  const items = [
    state.cfg.brain !== 'claude'
      ? ['Understanding', 'Built-in rules', 'off']
      : limits.brain === 'key_rejected'
        ? ['Understanding', 'Built-in rules · Claude key rejected', 'warn']
        : usedUp(limits.brain)
          ? ['Understanding', 'Built-in rules · AI limit reached today', 'warn']
          : ['Understanding', 'Claude', 'on'],
    state.cfg.speech !== 'sarvam'
      ? ['Voice', 'Browser', 'off']
      : usedUp(limits.voice)
        ? ['Voice', 'Browser · AI voice credits used up today', 'warn']
        : ['Voice', 'Sarvam', 'on'],
  ];
  if ((state.cfg.brain === 'claude' || state.cfg.speech === 'sarvam') && limits.callsLeft != null) {
    items.push(['AI calls left today', String(limits.callsLeft), limits.callsLeft > 0 ? 'on' : 'warn']);
  }
  // Which engines are on is for the team, not callers: shown only on a local
  // build (localhost), or on any host with ?status in the address.
  const showStatus = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)
    || new URLSearchParams(location.search).has('status');
  $('engines').hidden = !showStatus;
  $('engines').innerHTML = '';
  if (showStatus) for (const [label, value, mode] of items) {
    const li = document.createElement('li');
    if (mode !== 'on') li.className = mode;
    li.append(`${label} `);
    const b = document.createElement('b');
    b.textContent = value;
    li.append(b);
    $('engines').append(li);
  }
  // Sarvam hears which language is spoken, so there is nothing to pick. Only the
  // browser's own voice (the fallback) must be told which language to listen for.
  const anyLanguage = state.cfg.speech === 'sarvam' && !usedUp(limits.voice);
  $('langPick').hidden = anyLanguage;
  if (state.cfg.speech === 'sarvam' && !anyLanguage) {
    $('homeFine').textContent = "Today's AI voice credits are used up, so calls use your browser's voice. Prices and mechanics are sample data.";
  }
}

/** The next call greets in the language of the last one. */
function rememberLanguage(id) {
  if (!id || !state.cfg.languages.some((l) => l.id === id)) return;
  state.lang = id;
  try {
    localStorage.setItem('carfix-lang', id);
  } catch {
    /* private mode */
  }
}

function tickClock() {
  $('clock').textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?[AP]M$/i, '');
}

function wire() {
  $('callBtn').addEventListener('click', () => startCall());
  $('endBtn').addEventListener('click', hangUp);
  $('endedNew').addEventListener('click', () => {
    $('endedCard').hidden = true;
    state.callId = null;
    setScreen('home');
  });
  $('toBookingsBtn').addEventListener('click', () => setScreen('bookings'));
  $('homeBookings').addEventListener('click', () => setScreen('bookings'));
  $('bookingsBack').addEventListener('click', homeOrCall);
  $('bookingBack').addEventListener('click', () => setScreen('bookings'));
  $('tabCall').addEventListener('click', homeOrCall);
  $('tabBookings').addEventListener('click', () => setScreen('bookings'));
  $('keyboardBtn').addEventListener('click', () => openKeyboard($('typeForm').hidden));
  $('signupForm').addEventListener('submit', (event) => {
    event.preventDefault();
    signUp(true);
  });
  $('suSkip').addEventListener('click', () => signUp(false));
  $('signOut').addEventListener('click', signOut);
  $('ringAnswer').addEventListener('click', answerRing);
  $('ringDecline').addEventListener('click', declineRing);
  // Back from the background: catch up on anything missed.
  document.addEventListener('visibilitychange', () => !document.hidden && loadBookings());
  setInterval(() => !document.hidden && loadBookings(), 15000);

  $('orb').addEventListener('click', () => {
    if (state.phase === 'speaking') {
      state.skipReply = true;
      state.voice?.stopPlayback?.();
      state.synth?.stopPlayback();
    } else if (state.phase === 'hearing') {
      state.voice?.finishNow?.(); // "I'm done": send what was said
    } else if (state.phase === 'paused') {
      listen(state.callToken);
    }
  });
  $('transferEnd').addEventListener('click', endTransfer);

  $('typeForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $('typeInput').value.trim();
    if (!text || !state.callId || ['thinking', 'connecting', 'ended', 'idle', 'transfer', 'connected'].includes(state.phase)) return;
    $('typeInput').value = '';
    sendTurn(text);
  });
}

async function init() {
  wire();
  tickClock();
  setInterval(tickClock, 30 * 1000);
  startOrb();
  try {
    state.cfg = await api('/api/config');
  } catch {
    notice('Could not load the app settings. Check that the server is running, then reload the page.');
    $('callBtn').disabled = true;
    return;
  }
  document.title = state.cfg.brand;
  document.querySelectorAll('.brand-name').forEach((n) => (n.textContent = state.cfg.brand));
  $('brand').textContent = state.cfg.brand;
  buildLanguages();
  buildCities();
  showEngines();
  if (!state.token) return setScreen('signup');
  await loadBookings({ quiet: true });
  if (!state.token) return; // the server no longer knows this sign-in
  connectEvents();
  setScreen('home');
}

init();
