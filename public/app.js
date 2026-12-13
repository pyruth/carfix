/*
  The customer app: call, book, and look after the booking.

  The number comes first: the first screen asks for the mobile number, and
  the same number on any phone shows the same bookings and past calls (no
  code is sent yet: a demo).

  The call runs over the voice socket (public/voice-client.js,
  contracts/voice-client.md): it plays the agent, listens, handles talking
  over it, hold music while waiting for a person, and a dropped line picked
  up again. This file shows it: live captions, the "Book this visit?" card
  (from the server's `call` view), the handover, and the screen after the
  call (the exact spot, the booking as the mechanic moves it along). If the
  socket cannot open at all, the call falls back to the plain requests
  (/api/call/*): speak -> listen -> transcribe -> think -> speak.

  Waiting for a person: hold music and a waiting line; if nobody is at the
  desk, or nobody has taken the call after 20 minutes, the caller is told the
  team will call back and the call ends.
*/

import { CloudVoice, BrowserVoice, browserCanListen } from './voice.js';
import { el, icon, inr, cap, niceSlot, slotPhrase, phoneText, duration, phoneField } from './ui.js';
import { renderBookingList, renderBooking, timeline, openTimeSheet, openCancelSheet, openDeclineSheet, closeSheet, refreshTimeSheet, isOpen, needsSpot } from './bookings-view.js';

const $ = (id) => document.getElementById(id);
const phone = $('phone');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const TOKEN_KEY = 'carfix-customer';
const LANG_KEY = 'carfix-lang';
const PERSON = { text: 'I want to talk to a real person', label: 'I want to talk to a person' };
const LANGUAGE_NAMES = { en: 'English', hi: 'Hindi', kn: 'Kannada', ta: 'Tamil', te: 'Telugu' };

function readSaved(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function save(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* private mode: this visit only */
  }
}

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
  transport: 'socket', // socket | http: how the current call runs
  socketFailed: false, // the socket never opened on this page: use the plain requests
  sock: null, // the voice-socket call in progress (see startSocketCall)
  calls: [], // past calls, from any phone signed in with this number
  callsSignature: '',
  lang: readSaved(LANG_KEY) || 'en', // the language of the last call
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
  muted: false,
  heardCaller: false, // the caller has spoken on this call (the language is known)
  token: readSaved(TOKEN_KEY),
  customer: null,
  bookings: [],
  openBookingId: null,
  bookingSignature: '',
  seenStatus: new Map(), // booking id -> status, to tell the customer what changed
  seenNotice: new Map(), // booking id -> when its latest team message was sent
  unread: 0,
  ring: null, // a reminder call ringing: { id, bookingId, label }
  handledRings: new Set(), // rings answered or declined here, so a refresh never brings them back
  events: null,
  startedAt: 0,
  timer: null,
  sttErrors: 0,
  quietTurns: 0, // listens in a row that heard nothing useful
  voiceNoticeShown: false,
  skipReply: false,
  lastSaid: '',
  lastReply: null, // to carry on after the line drops
  lastAgent: null,
  pendingAsk: null, // something to say as soon as the call answers ("talk to a person")
  poll: null,
  bannerTimer: null,
  bookedId: null, // the booking just made, for the screen after the call
  spot: null, // { id, back, lat, lng } while adding the exact spot
};

/* ---------- small helpers ---------- */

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

function setScreen(name) {
  phone.dataset.screen = name;
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('on', s.dataset.name === name));
  if (name !== 'booking') {
    state.openBookingId = null;
    closeSheet();
  }
  if (name === 'bookings' || name === 'booking') {
    state.unread = 0;
    updateBadges();
    $('banner').hidden = true;
  }
  if (name !== 'call') $('langMenu').hidden = true;
  const on = document.querySelector('.screen.on');
  if (on) on.scrollTop = 0;
}

const inCall = () => state.callId && !['ended', 'idle'].includes(state.phase);
const languageName = (id) => LANGUAGE_NAMES[id] || state.cfg.languages.find((l) => l.id === id)?.name || id;

function fillIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((node) => {
    if (!node.firstChild || node.firstChild.nodeType !== 1 || node.firstChild.tagName.toLowerCase() !== 'svg') {
      node.prepend(icon(node.dataset.icon, Number(node.dataset.size) || 22));
    }
  });
}

/* ---------- home ---------- */

function renderHome() {
  const c = state.customer;
  const returning = Boolean(c && (c.phone || c.name || state.bookings.length));
  phone.classList.toggle('returning', returning);
  $('homeSignIn').hidden = Boolean(state.token); // the number came first: nothing to sign in to
  $('homeAccount').hidden = !state.token;
  $('homeAccount').replaceChildren(c && c.name ? c.name.slice(0, 1).toUpperCase() : icon('users', 18));
  $('homeBookings').hidden = state.bookings.length === 0;
  $('hello').hidden = !(c && c.name);
  $('hello').textContent = c && c.name ? `Hi ${c.name}` : '';
  $('heroSub').textContent = returning
    ? "Tell us what's wrong. We'll tell you the price and send a mechanic to your door."
    : "Say what's wrong in your own language. No forms.";
  const away = c && c.otherCity && !c.city;
  $('notServed').hidden = !away;
  if (away) $('notServed').textContent = `We're not in ${c.otherCity} yet. We'll message you when we start there. Stuck on the road? Call anyway and we'll connect you to a person.`;
  renderNextVisit();
}

function renderNextVisit() {
  const next = state.bookings.filter(isOpen).sort((a, b) => a.slot.startsAt - b.slot.startsAt)[0];
  const box = $('nextVisit');
  box.hidden = !next;
  if (!next) return box.replaceChildren();
  const m = next.mechanic ? next.mechanic.firstName : 'Your mechanic';
  let strip = null;
  if (next.status === 'quoted' && next.finalQuote) {
    strip = el('div', { class: 'strip' }, icon('tag', 18), el('span', { text: 'The final price is waiting for your OK' }), el('button', { type: 'button', class: 'pill-sm green', text: 'See', onclick: () => openBooking(next.id) }));
  } else if (needsSpot(next)) {
    strip = el('div', { class: 'strip' }, icon('pin', 18), el('span', { text: `Add your exact spot so ${m} finds the car` }), el('button', { type: 'button', class: 'pill-sm green', text: 'Add', onclick: () => openSpot(next.id, 'home') }));
  }
  const label = next.status === 'on_the_way' ? `${m} is on the way` : next.status === 'arrived' ? `${m} is with your car` : 'Your next visit';
  box.replaceChildren(
    el(
      'div',
      { class: 'card next' },
      el(
        'button',
        { type: 'button', class: 'next-main', onclick: () => openBooking(next.id) },
        el('span', { class: 'tile amber' }, icon('cal', 20)),
        el('span', {}, el('small', { text: label }), el('b', { text: niceSlot(next.slot.label) }), el('small', { text: [next.mechanic && next.mechanic.firstName, cap(next.jobs.join(' + '))].filter(Boolean).join(' · ') })),
        el('span', { class: 'chev' }, icon('chev', 20)),
      ),
      strip,
    ),
  );
}

function updateBadges() {
  $('bookingsBadge').hidden = state.unread === 0;
  $('bookingsBadge').textContent = String(state.unread);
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
  state.bannerTimer = setTimeout(() => (banner.hidden = true), 6000);
}

// What the customer is told when a booking moves on without them.
const CHANGE_NEWS = {
  on_the_way: (b) => [`${b.mechanic?.firstName || 'Your mechanic'} is on the way`, `Coming ${slotPhrase(b.slot.label)} for your ${b.jobs.join(' + ').toLowerCase()}.`],
  arrived: (b) => [`${b.mechanic?.firstName || 'Your mechanic'} has arrived`, 'The final price comes here before any work.'],
  quoted: (b) => ['Final price ready', `${b.mechanic?.firstName || 'Your mechanic'} checked your car. Approve it to start the work.`],
  done: () => ['Your car is fixed', 'Thank you for using CarFix.'],
  cancelled: () => ['Visit cancelled', 'Call us any time you need us.'],
};

/* ---------- the account: the number, entered first ---------- */

function storeToken(token) {
  state.token = token;
  save(TOKEN_KEY, token);
}

/** The first screen: the mobile number. `again` shows a way back (changing the number). */
function openNumber({ again = false } = {}) {
  $('signInError').hidden = true;
  $('signInBack').hidden = !again;
  $('signInTitle').textContent = again ? 'Use another number' : 'Your mobile number';
  setScreen('signin');
  requestAnimationFrame(() => $('signInPhoneInput')?.focus({ preventScroll: true }));
}

/** Fetch the customer's bookings and redraw whatever is showing them. */
async function loadBookings({ quiet = false } = {}) {
  if (!state.token) {
    state.customer = null;
    state.bookings = [];
    renderHome();
    return;
  }
  let data;
  try {
    data = await api('/api/me');
  } catch {
    return;
  }
  state.customer = data.customer;
  state.bookings = data.bookings;
  state.calls = data.calls || [];
  // An account made on this phone before numbers came first: ask for the number now.
  if (!data.customer.phone && !inCall() && phone.dataset.screen !== 'signin') openNumber();
  // A reminder already ringing when the app opened, or one that ended unseen.
  if (data.ring && !state.ring && !state.handledRings.has(data.ring.id)) ringing(data.ring);
  else if (!data.ring && state.ring) stopRinging();
  renderHome();
  renderCalls();
  const signature = JSON.stringify(data.bookings);
  if (signature === state.bookingSignature) return;
  state.bookingSignature = signature;

  for (const b of data.bookings) {
    // A new message from the team about a booking (mechanic changed, missed visit, price reason).
    const noticeAt = b.notice ? b.notice.at : null;
    const seenNotice = state.seenNotice.get(b.id);
    state.seenNotice.set(b.id, noticeAt);
    if (!quiet && noticeAt && seenNotice !== undefined && seenNotice !== noticeAt && !(phone.dataset.screen === 'booking' && state.openBookingId === b.id)) {
      state.unread += 1;
      showBanner('Message from the CarFix team', b.notice.text, () => openBooking(b.id));
      state.seenStatus.set(b.id, b.status);
      continue;
    }
    const before = state.seenStatus.get(b.id);
    state.seenStatus.set(b.id, b.status);
    if (quiet || !before || before === b.status || !CHANGE_NEWS[b.status]) continue;
    if (phone.dataset.screen === 'booking' && state.openBookingId === b.id) continue;
    const [title, body] = CHANGE_NEWS[b.status](b);
    state.unread += 1;
    showBanner(title, body, () => openBooking(b.id));
  }
  updateBadges();
  renderBookings();
  if (state.openBookingId) drawBooking();
  if (phone.dataset.screen === 'booked') drawBooked();
  bookedByTeam();
}

/** The team booked the call we handed over: show "You're booked", on hold or after the call. */
function bookedByTeam() {
  const callId = state.waitingFor || (['transfer', 'connected'].includes(state.phase) && state.lastAgent ? state.lastAgent.callId : null);
  if (!callId) return;
  const b = state.bookings.find((x) => x.callId === callId);
  if (!b) return;
  // Still talking to the person who booked it: the booking shows when the call ends.
  if (state.transport === 'socket' && state.sock && ['transfer', 'connected'].includes(state.phase)) return;
  state.waitingFor = null;
  if (['transfer', 'connected'].includes(state.phase)) {
    stopPolling();
    stopTimer();
    setPhase('ended');
  }
  if (!['ended', 'call', 'home', 'bookings'].includes(phone.dataset.screen)) return; // busy elsewhere: the booking list has it
  state.bookedId = b.id;
  $('bookedWhen').textContent = 'Booked by the CarFix team';
  const m = b.mechanic ? b.mechanic.firstName : 'Your mechanic';
  $('bookedSub').textContent = b.where === 'workshop' ? `The garage picks up your car ${slotPhrase(b.slot.label)}.` : `${m} comes ${slotPhrase(b.slot.label)}.`;
  $('bookedTimeline').replaceChildren();
  drawBooked();
  setScreen('booked');
}

function renderBookings() {
  const c = state.customer;
  $('bookingsWho').textContent = c && c.phone ? `For ${phoneText(c.phone)}` : 'On this phone';
  renderBookingList($('bookingList'), state.bookings, { open: openBooking, addSpot: (id) => openSpot(id, 'bookings') });
  $('bookingsEmpty').hidden = state.bookings.length > 0;
  renderCalls({ force: true });
}

const CALL_END = { booked: 'Booked', quoted: 'Price given', handoff: 'Passed to our team', not_served: 'Not in our area yet', abandoned: 'Call cut off', ended: 'Ended', done: 'Done', in_progress: 'On the call' };
const callWhen = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });

/** Past calls, from any phone signed in with this number, under the bookings. */
function renderCalls({ force = false } = {}) {
  const signature = JSON.stringify(state.calls);
  if (!force && signature === state.callsSignature) return;
  state.callsSignature = signature;
  $('callsTitle').hidden = !state.calls.length;
  $('callList').replaceChildren(
    ...state.calls.map((c) => {
      const mins = c.durationSec ? ` · ${Math.max(1, Math.round(c.durationSec / 60))} min` : '';
      const linked = c.bookingId && state.bookings.some((b) => b.id === c.bookingId);
      return el(
        linked ? 'button' : 'div',
        { ...(linked ? { type: 'button', onclick: () => openBooking(c.bookingId) } : {}), class: `card call-item${linked ? ' linked' : ''}` },
        el('small', { text: `${c.startedAt ? callWhen.format(new Date(c.startedAt)) : ''}${mins}${c.kind === 'reminder' ? ' · reminder call' : ''}` }),
        el('b', { text: cap(c.summary) || 'Call' }),
        el('small', { class: 'call-end', text: [CALL_END[c.status] || cap(String(c.status || '').replace(/_/g, ' ')), c.bookingId].filter(Boolean).join(' · ') }),
        linked ? el('span', { class: 'chev' }, icon('chev', 18)) : null,
      );
    }),
  );
}

function openBookings() {
  renderBookings();
  setScreen('bookings');
}

function openBooking(id) {
  setScreen('booking');
  state.openBookingId = id;
  $('bookingBody').scrollTop = 0;
  drawBooking();
}

function drawBooking() {
  const b = state.bookings.find((x) => x.id === state.openBookingId);
  if (!b) return;
  $('bookingHead').textContent = `Booking ${b.id}`;
  const changeTime = () =>
    openTimeSheet($('sheet'), b, {
      load: (from, days) => api(`/api/me/bookings/${b.id}/times?from=${from || ''}&days=${days}`),
      save: (date, startHour) => bookingAction(b.id, 'time', { date, startHour }),
    });
  renderBooking($('bookingBody'), $('bookingBottom'), b, {
    changeTime,
    addSpot: () => openSpot(b.id, 'booking'),
    cancel: () => openCancelSheet($('sheet'), b, { cancel: () => bookingAction(b.id, 'cancel'), changeTime }),
    approve: () => bookingAction(b.id, 'decision', { decision: 'approve' }),
    decline: () => openDeclineSheet($('sheet'), b, { decline: () => bookingAction(b.id, 'decision', { decision: 'decline' }), talk: talkToPerson }),
    call: () => startCall(),
    talk: talkToPerson,
    // A final price far above the usual range: the desk calls them back.
    talkToDesk: () => bookingAction(b.id, 'talk'),
  });
}

/** One change to a booking; the redraw follows from the fresh list. */
async function bookingAction(id, what, body = {}) {
  const result = await api(`/api/me/bookings/${id}/${what}`, { method: 'POST', body });
  const i = state.bookings.findIndex((b) => b.id === id);
  if (i >= 0) state.bookings[i] = result.booking;
  state.seenStatus.set(id, result.booking.status);
  if (state.openBookingId === id) drawBooking();
  loadBookings({ quiet: true });
  return result.booking;
}

/* ---------- after booking: the number, then the exact spot ---------- */

function showBooked(agent) {
  state.bookedId = agent.booking.id;
  $('bookedWhen').textContent = `Call ended · ${duration(Date.now() - state.startedAt)}`;
  const slot = slotPhrase(agent.booking.slot);
  $('bookedSub').textContent = agent.job && agent.job.where === 'workshop'
    ? `The garage picks up your car ${slot}.`
    : `${agent.booking.mechanic} comes ${slot}.`;
  $('bookedTimeline').replaceChildren();
  drawBooked();
  setScreen('booked');
}

function drawBooked() {
  const b = state.bookings.find((x) => x.id === state.bookedId);
  const m = b && b.mechanic ? b.mechanic.firstName : 'Your mechanic';
  // The number came first, so the one step left after booking is the exact spot.
  const spotNeeded = b ? needsSpot(b) : true;
  const box = $('bookedStep');

  if (spotNeeded && b) {
    const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
    const share = el('button', { type: 'button', class: 'btn primary' }, icon('locate', 18), 'Share my location');
    share.addEventListener('click', () => {
      error.hidden = true;
      share.disabled = true;
      locate()
        .then((pos) => bookingAction(b.id, 'spot', { lat: pos.lat, lng: pos.lng }))
        .then(() => drawBooked())
        .catch((err) => {
          error.textContent = err.message;
          error.hidden = false;
          share.disabled = false;
        });
    });
    box.replaceChildren(
      el(
        'div',
        { class: 'step-card' },
        el('b', { text: 'Needed: your exact spot' }),
        el('p', { text: `So ${m} finds the car without calling around.` }),
        error,
        share,
        el('button', { type: 'button', class: 'btn outline small', text: 'Type the address instead', onclick: () => openSpot(b.id, 'booked') }),
      ),
    );
  } else if (b) {
    box.replaceChildren(
      el(
        'div',
        { class: 'step-card green' },
        el('b', { text: 'All set' }),
        el('p', { text: b.where === 'workshop' ? 'The garage has your number.' : `${m} has your number and the exact spot.` }),
        el('button', { type: 'button', class: 'btn primary small', text: 'See the booking', onclick: () => openBooking(b.id) }),
      ),
    );
  } else {
    box.replaceChildren();
  }
  if (b) $('bookedTimeline').replaceWith(Object.assign(timeline(b, { booked: true }), { id: 'bookedTimeline' }));
}

/** A new name (or number) from "Your details". If the number has an account, this phone joins it. */
async function saveDetails(body) {
  const result = await api('/api/me/details', { method: 'POST', body });
  state.customer = result.customer;
  connectEvents(); // the account may have changed
  await loadBookings({ quiet: true });
  return result.customer;
}

function locate() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('This phone cannot share its location here. Type the address instead.'));
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy }),
      () => reject(new Error('Could not get your location. Allow it, or type the address instead.')),
      { enableHighAccuracy: true, timeout: 10000 },
    );
  });
}

/* ---------- the exact spot ---------- */

function openSpot(id, back) {
  const b = state.bookings.find((x) => x.id === id);
  if (!b) return;
  const m = b.mechanic ? b.mechanic.firstName : 'Your mechanic';
  state.spot = { id, back, lat: b.spot ? b.spot.lat : null, lng: b.spot ? b.spot.lng : null };
  $('spotHead').textContent = `Booking ${b.id}`;
  $('spotSub').textContent = `In ${[b.area, b.city].filter(Boolean).join(', ')}. ${m} needs the exact spot.`;
  $('spotLocateSub').textContent = state.spot.lat != null ? 'Location added. Tap to update it.' : `One tap. ${m} gets a map pin.`;
  $('spotLocate').classList.toggle('done', state.spot.lat != null);
  $('spotAddress').value = b.spot && b.spot.address ? b.spot.address : '';
  $('spotLandmark').value = b.spot && b.spot.landmark ? b.spot.landmark : '';
  $('spotNote').textContent = `Only ${m} and our team see it, for this visit.`;
  $('spotError').hidden = true;
  $('spotSave').disabled = false;
  setScreen('spot');
}

function leaveSpot() {
  const s = state.spot;
  state.spot = null;
  if (!s) return setScreen('home');
  if (s.back === 'booked') {
    drawBooked();
    return setScreen('booked');
  }
  if (s.back === 'booking') return openBooking(s.id);
  if (s.back === 'bookings') return openBookings();
  setScreen('home');
}

async function locateForSpot() {
  const s = state.spot;
  if (!s) return;
  $('spotError').hidden = true;
  $('spotLocateSub').textContent = 'Finding you…';
  try {
    const pos = await locate();
    s.lat = pos.lat;
    s.lng = pos.lng;
    $('spotLocate').classList.add('done');
    $('spotLocateSub').textContent = `Location added (within ${Math.max(5, Math.round(pos.accuracy))} m)`;
  } catch (err) {
    $('spotLocateSub').textContent = 'One tap. The mechanic gets a map pin.';
    $('spotError').textContent = err.message;
    $('spotError').hidden = false;
  }
}

async function saveSpot(event) {
  event.preventDefault();
  const s = state.spot;
  if (!s) return;
  const address = $('spotAddress').value.trim();
  if (!address && s.lat == null) {
    $('spotError').textContent = 'Share your location, or type the address.';
    $('spotError').hidden = false;
    return;
  }
  $('spotSave').disabled = true;
  try {
    await bookingAction(s.id, 'spot', { address, landmark: $('spotLandmark').value.trim(), lat: s.lat, lng: s.lng });
    leaveSpot();
  } catch (err) {
    $('spotError').textContent = err.message;
    $('spotError').hidden = false;
    $('spotSave').disabled = false;
  }
}

/* ---------- your details, sign in, sign out ---------- */

function openAccount() {
  const c = state.customer || {};
  $('accountInitial').replaceChildren(c.name ? c.name.slice(0, 1).toUpperCase() : icon('users', 30));
  const rows = $('accountRows');
  const row = (label, value, action, edit) => {
    const box = el('div', { class: 'drow' });
    const show = () =>
      box.replaceChildren(
        ...[
          el('span', {}, el('small', { text: label }), el('b', { text: value || 'Not added' })),
          action ? el('button', { type: 'button', class: 'pill-sm', text: action, onclick: () => edit(box, show) }) : null,
        ].filter(Boolean),
      );
    show();
    return box;
  };
  const editor = (kind) => (box, show) => {
    const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
    let input;
    let field;
    if (kind === 'phone') {
      const f = phoneField('accountPhone');
      input = f.input;
      field = f.node;
    } else {
      input = el('input', { class: 'plain', id: 'accountName', type: 'text', maxlength: '40', autocomplete: 'given-name', 'aria-label': 'Your name' });
      input.value = c.name || '';
      field = input;
    }
    const go = el('button', { type: 'submit', class: 'pill-sm green', text: 'Save' });
    const form = el(
      'form',
      { novalidate: true },
      field,
      error,
      el('span', { class: 'chips' }, go, el('button', { type: 'button', class: 'pill-sm', text: 'Cancel', onclick: show })),
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!input.value.trim()) return show();
      go.disabled = true;
      try {
        await saveDetails({ [kind]: input.value.trim() });
        openAccount();
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
        go.disabled = false;
      }
    });
    box.replaceChildren(el('span', {}, el('small', { text: kind === 'phone' ? 'Mobile' : 'Name' }), form));
    input.focus();
  };
  rows.replaceChildren(
    ...[
      row('Name', c.name, c.name ? 'Edit' : 'Add', editor('name')),
      row('Mobile', c.phone ? phoneText(c.phone) : null, c.phone ? 'Change' : 'Add', editor('phone')),
      c.cityName || c.otherCity ? row('City', c.cityName || c.otherCity) : null,
    ].filter(Boolean),
  );
  setScreen('account');
}

/** The number, first: a number seen before opens its bookings and past calls on this phone. */
async function signIn(event) {
  event.preventDefault();
  const input = $('signInPhoneInput');
  const error = $('signInError');
  error.hidden = true;
  if (!input.value.trim()) {
    error.textContent = 'Enter your 10-digit mobile number.';
    error.hidden = false;
    return;
  }
  $('signInGo').disabled = true;
  try {
    const result = await api('/api/me', { method: 'POST', body: { phone: input.value.trim() } });
    storeToken(result.token);
    state.customer = result.customer;
    state.bookingSignature = '';
    state.callsSignature = '';
    state.seenStatus.clear();
    state.seenNotice.clear();
    input.value = '';
    connectEvents();
    await loadBookings({ quiet: true });
    renderHome();
    if (state.bookings.some(isOpen)) openBookings();
    else setScreen('home');
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  } finally {
    $('signInGo').disabled = false;
  }
}

function signOut() {
  if (inCall()) hangUp({ quiet: true });
  storeToken(null);
  state.customer = null;
  state.bookings = [];
  state.calls = [];
  state.bookingSignature = '';
  state.callsSignature = '';
  state.seenStatus.clear();
  state.events?.close();
  state.events = null;
  renderHome();
  openNumber();
}

/* ---------- live updates and calls from CarFix ---------- */

function connectEvents() {
  state.events?.close();
  state.events = null;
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
    if (event.type === 'booking' || event.type === 'customer' || event.type === 'call') {
      clearTimeout(state.reloadTimer);
      state.reloadTimer = setTimeout(() => loadBookings(), 200);
    }
    // A time was booked or held somewhere: an open "Change the time" sheet looks again.
    if (event.type === 'slots' || event.type === 'booking') refreshTimeSheet();
  };
  state.events = events;
}

function ringing(event) {
  // Busy on another call: it shows as missed, and the booking stays as it is.
  if (inCall()) return;
  state.ring = event;
  state.ringReturn = phone.dataset.screen;
  $('ringWhen').textContent = niceSlot(event.label || '');
  $('ringWhen').hidden = !event.label;
  setScreen('ring');
  if (navigator.vibrate) navigator.vibrate([400, 200, 400]);
}

function stopRinging() {
  if (phone.dataset.screen === 'ring') setScreen(state.ringReturn && !['ring', 'loading'].includes(state.ringReturn) ? state.ringReturn : 'home');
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

/* ---------- the call screen ---------- */

const TURN = {
  speaking: ['talk', 'CarFix is talking…'],
  listening: ['you', 'Your turn · speak'],
  hearing: ['you', 'Listening…'],
  paused: ['off', 'Tap here when you want to speak'],
  transcribing: ['wait', 'One moment…'],
  thinking: ['wait', 'One moment…'],
  connecting: ['wait', 'Calling…'],
  transfer: ['wait', 'Waiting for the team…'],
  connected: ['you', 'With the CarFix team'],
  ended: ['off', 'Call ended'],
  idle: ['off', ''],
};

function updateTurn() {
  let [kind, text] = TURN[state.phase] || TURN.idle;
  if (state.phase === 'listening' && state.listenMode === 'typing') text = 'Your turn · type below';
  if (state.muted && ['listening', 'hearing', 'paused'].includes(state.phase)) [kind, text] = ['off', "You're muted · tap to talk"];
  const turn = $('turn');
  turn.className = `turn ${kind}`;
  $('turnText').textContent = text;
  turn.setAttribute(
    'aria-label',
    state.phase === 'speaking' ? `${text} Tap to skip.` : state.phase === 'hearing' ? `${text} Tap when you are done.` : text,
  );
}

function setPhase(phase) {
  state.phase = phase;
  phone.dataset.phase = phase;
  updateTurn();
  updateStatus();
}

function updateStatus() {
  const t = duration(Date.now() - state.startedAt);
  const text = {
    connecting: 'Calling…',
    transfer: `On hold · ${t}`,
    connected: `With the team · ${t}`,
    ended: 'Call ended',
    idle: '',
  }[state.phase];
  $('callStatus').textContent = text ?? `On call · ${t}`;
}

function startTimer({ keep = false } = {}) {
  if (!keep) state.startedAt = Date.now();
  clearInterval(state.timer);
  state.timer = setInterval(updateStatus, 1000);
  updateStatus();
}

function stopTimer() {
  clearInterval(state.timer);
}

/** With our cloud voice the language is heard, not chosen; the browser's own voice must be told. */
function setLangChip(lang) {
  const chip = $('langChip');
  const canChange = state.listenMode === 'browser';
  chip.disabled = !canChange;
  if (!canChange && !state.heardCaller && state.cfg.speech === 'sarvam') {
    chip.replaceChildren('Any language');
    return;
  }
  chip.replaceChildren(languageName(lang));
  if (canChange) chip.append(' · ', el('u', { text: 'change' }));
}

function toggleLangMenu() {
  const menu = $('langMenu');
  if (!menu.hidden) {
    menu.hidden = true;
    return;
  }
  menu.replaceChildren(
    el('p', { text: 'I will listen for' }),
    ...state.cfg.languages.map((l) =>
      el(
        'button',
        {
          type: 'button',
          role: 'menuitemradio',
          'aria-checked': String(l.id === state.lang),
          onclick: () => {
            menu.hidden = true;
            chooseLanguage(l.id);
            setLangChip(l.id);
            // Listening now in the old language: start again in the new one.
            if (['listening', 'hearing'].includes(state.phase) && state.listenMode === 'browser') {
              state.voice?.cancelRecord?.();
              listen(state.callToken);
            }
          },
        },
        el('span', { text: languageName(l.id) }),
        l.id === state.lang ? icon('check', 18) : null,
      ),
    ),
  );
  menu.hidden = false;
}

function addLine(kind, text, lang) {
  const list = $('captions');
  if (kind === 'assistant') list.querySelectorAll('.assistant:not(.old), .caller:not(.old)').forEach((li) => li.classList.add('old'));
  const li = el('li', { class: kind, lang: lang || null, text });
  list.append(li);
  scrollCaptions();
  return li;
}

function scrollCaptions() {
  const list = $('captions');
  requestAnimationFrame(() => list.scrollTo({ top: list.scrollHeight, behavior: reducedMotion ? 'auto' : 'smooth' }));
}

function showTyping() {
  hideTyping();
  $('captions').append(el('li', { class: 'typing', id: 'typingDots', 'aria-label': 'Thinking' }, el('i'), el('i'), el('i')));
  scrollCaptions();
}

function hideTyping() {
  $('typingDots')?.remove();
}

function openKeyboard(open) {
  $('typeForm').hidden = !open;
  $('keyboardBtn').setAttribute('aria-pressed', String(open));
  if (open) $('typeInput').focus({ preventScroll: true });
}

const given = (v) => v && !/not given/i.test(v);

/** "Book this visit?": the offer on screen, so a tap does what "yes" does. */
function addOffer(agent) {
  const o = agent.offer;
  const sub = [agent.car && given(agent.car.name) ? agent.car.name : null, agent.area && given(agent.area.name) ? agent.area.name : null].filter(Boolean).join(' · ');
  const price = o.visitFee
    ? [`${inr(o.visitFee)} visit fee`, 'Pay at your door. Repair price comes before any work.']
    : [`${inr(o.low)}–${inr(o.high)}`, 'The usual price. You approve the final price before any work.'];
  const row = (tile, iconName, title, small) =>
    el('div', { class: 'offer-row' }, el('span', { class: `tile ${tile}` }, icon(iconName, 20)), el('span', {}, el('b', { text: title }), small ? el('small', { text: small }) : null));
  const card = el(
    'li',
    { class: 'card offer' },
    el('h3', { text: 'Book this visit?' }),
    row('green', 'wrench', cap(agent.job ? agent.job.name : 'Car check'), sub),
    row('amber', 'cal', niceSlot(o.slot), o.where === 'workshop' ? 'The garage picks up your car' : 'A mechanic comes to you'),
    row('', 'tag', price[0], price[1]),
    el(
      'div',
      { class: 'offer-actions' },
      el('button', { type: 'button', class: 'btn primary', text: 'Yes, book it', onclick: () => sendTurn('yes', { label: 'Yes, book it' }) }),
      el('button', { type: 'button', class: 'btn outline', text: 'Another time', onclick: () => sendTurn('no', { label: 'Another time' }) }),
    ),
  );
  $('captions').append(card, el('li', { class: 'offer-hint', text: state.listenMode === 'typing' ? 'Or type “yes”.' : 'Or just say “yes” on the call.' }));
  scrollCaptions();
}

function settleOffers() {
  $('captions').querySelectorAll('.offer:not(.done)').forEach((o) => o.classList.add('done'));
}

/** Handing over to a person: who is coming, and what they already know. */
function addHandover(agent) {
  const urgent = agent.handoffReason === 'emergency';
  const chips = [agent.job && agent.job.name, agent.car && given(agent.car.name) && agent.car.name, agent.area && given(agent.area.name) && agent.area.name].filter(Boolean);
  const card = el(
    'li',
    { class: 'card handover', id: 'handover' },
    el('span', { class: 'tile amber' }, icon('users', 20)),
    el(
      'div',
      {},
      el('b', { id: 'handoverTitle', text: urgent ? 'Connecting you to a person now' : 'Connecting you to a person' }),
      el('p', {
        id: 'handoverSub',
        text: urgent
          ? 'If you are on the road, move somewhere safe and switch on your hazard lights. The team can see what you told us.'
          : "Stay on the line. They can see what you told us, so you won't have to repeat it.",
      }),
    ),
    chips.length ? el('div', { class: 'chips' }, chips.map((c) => el('span', { text: cap(c) }))) : null,
  );
  $('handover')?.remove();
  $('captions').append(card);
  scrollCaptions();
}

/* ---------- the call ---------- */

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readingTime = (text) => Math.min(9000, 1200 + text.length * 45);

function micMessage(err) {
  if (!navigator.mediaDevices) return 'The microphone needs a secure page (https or localhost). You can type your replies.';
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

const blocked = (err) => err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');

/** Set up speaking and listening. Returns 'blocked' if the microphone was refused. */
async function setUpVoice({ typing = false } = {}) {
  state.voice = null;
  state.listenMode = 'typing';
  state.speakMode = 'none';
  if (state.cfg.speech === 'sarvam') {
    const v = new CloudVoice();
    try {
      await v.initPlayback();
      state.voice = v;
      state.speakMode = 'cloud';
      if (typing) return 'ok';
      await v.initMic();
      state.listenMode = 'cloud';
    } catch (err) {
      if (blocked(err)) return 'blocked';
      notice(micMessage(err));
    }
    return 'ok';
  }
  const v = new BrowserVoice();
  await v.start();
  state.voice = v;
  state.speakMode = 'browser';
  if (typing) return 'ok';
  if (!browserCanListen) {
    notice('This browser cannot listen. Type your replies, or open the page in Chrome or Edge to speak.');
    return 'ok';
  }
  // Ask for the microphone now, on the "Calling…" screen, not halfway through the call.
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
  } catch (err) {
    if (blocked(err)) return 'blocked';
  }
  state.listenMode = 'browser';
  return 'ok';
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
  setLangChip(state.lang);
  refreshLimits();
}

/** The server may run a call on the browser's voice (for example when the daily AI limit is reached). */
async function useBrowserVoice() {
  const typing = state.listenMode === 'typing';
  if (state.voice) state.voice.stop();
  const v = new BrowserVoice();
  await v.start();
  state.voice = v;
  state.speakMode = 'browser';
  state.listenMode = browserCanListen && !typing ? 'browser' : 'typing';
}

function resetCallScreen() {
  $('captions').replaceChildren();
  openKeyboard(false);
  $('langMenu').hidden = true;
  notice('');
  stopPolling();
  state.sttErrors = 0;
  state.quietTurns = 0;
  state.lastSaid = '';
  state.lastReply = null;
  state.lastAgent = null;
  state.heardCaller = false;
  state.voiceNoticeShown = false;
  popupsShown.clear();
}

function stopPolling() {
  clearInterval(state.poll);
  state.poll = null;
}

function setMuted(muted) {
  const was = state.muted;
  state.muted = muted;
  $('muteBtn').setAttribute('aria-pressed', String(muted));
  $('muteLabel').textContent = muted ? 'Unmute' : 'Mute';
  if (state.transport === 'socket') {
    state.sock?.call?.mute(muted);
    return updateTurn();
  }
  if (muted) state.voice?.cancelRecord?.();
  updateTurn();
  if (was && !muted && inCall() && ['listening', 'hearing', 'paused'].includes(state.phase) && state.listenMode !== 'typing') listen(state.callToken);
}

/**
 * Start a call: over the voice socket, or (if it never opened on this page) the
 * plain requests. The number comes first: without it, the number screen.
 */
function startCall(opts = {}) {
  if (!state.token) return openNumber();
  if (!state.socketFailed && window.CarfixVoice && typeof window.CarfixVoice.connect === 'function' && 'WebSocket' in window) return startSocketCall(opts);
  return startHttpCall(opts);
}

/**
 * A call over the plain requests (/api/call/*). `resume` carries on a call whose
 * line dropped, if the server still has it open; `ask` says something for the
 * caller as soon as it answers.
 */
async function startHttpCall({ ringId = null, typing = false, resume = false, ask = null } = {}) {
  state.transport = 'http';
  closeSheet();
  const token = ++state.callToken;
  state.turnToken += 1;
  if (state.voice) state.voice.stop();
  setMuted(false);
  const from = resume && state.callId && state.lastReply ? { callId: state.callId, reply: state.lastReply } : null;
  if (from) {
    setPhase('thinking');
    startTimer({ keep: true });
  } else {
    state.callId = null;
    resetCallScreen();
    state.startLang = state.lang;
    chooseLanguage(state.lang);
    setPhase('connecting');
    startTimer();
  }
  setScreen('call');

  const voice = await setUpVoice({ typing }); // inside the tap, so the browser allows audio and the microphone
  if (token !== state.callToken) return;
  if (voice === 'blocked') {
    state.voice?.stop();
    state.callToken += 1;
    stopTimer();
    setPhase('idle');
    return setScreen('micblocked');
  }
  setLangChip(state.lang);
  if (state.listenMode === 'typing') openKeyboard(true);

  try {
    if (from) {
      const status = await api(`/api/call/status?callId=${encodeURIComponent(from.callId)}`).catch(() => null);
      if (token !== state.callToken) return;
      if (status && !status.agent.endedAt) {
        state.callId = from.callId;
        addLine('note', "You're back on the call. Here's where we were:");
        return deliver(from.reply, token);
      }
      // That call is closed now: start a fresh one.
      state.callId = null;
      resetCallScreen();
      setPhase('connecting');
      startTimer();
    }
    state.pendingAsk = ask;
    const reply = await api('/api/call/start', { method: 'POST', body: { lang: state.lang, ringId } });
    if (token !== state.callToken) return;
    state.callId = reply.callId;
    await deliver(reply, token, { first: true });
  } catch (err) {
    if (token === state.callToken) fail(err);
  }
}

const talkToPerson = () => startCall({ ask: PERSON });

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
    state.skipReply = false;
    if (await state.voice.speak(reply.say, reply.locale, isCurrent)) return;
    notice('This device has no voice for this language, so replies are shown as text. Listening still works.');
  }
  if (isCurrent() && !state.skipReply) await wait(readingTime(reply.say));
}

/** Show and speak one reply, then listen or finish. */
async function deliver(reply, token, { first = false } = {}) {
  const turn = state.turnToken;
  const isCurrent = () => token === state.callToken && turn === state.turnToken;
  hideTyping();
  state.locale = reply.locale;
  state.lastAgent = reply.agent;
  if (!reply.ended) state.lastReply = reply;
  if (reply.speech !== 'sarvam' && state.speakMode === 'cloud') await switchToBrowserVoice(reply.voiceNotice);
  if (reply.lang !== state.lang && state.heardCaller) state.lang = reply.lang;
  setLangChip(reply.lang);
  if (reply.say) {
    state.lastSaid = reply.say;
    addLine('assistant', reply.say, reply.lang);
    if (first && !state.pendingAsk) addLine('note', state.listenMode === 'typing' ? 'Type your reply below.' : 'Speak in your own words when it’s your turn.');
    if (!reply.ended && reply.agent && reply.agent.step === 'choose' && reply.agent.offer) addOffer(reply.agent);
    setPhase('speaking');
    await speak(reply, isCurrent);
  }
  if (!isCurrent()) return;
  if (reply.ended) return finish(reply.agent);
  if (state.pendingAsk) {
    const ask = state.pendingAsk;
    state.pendingAsk = null;
    return sendTurn(ask.text, { token, label: ask.label });
  }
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
  if (state.muted) return; // the turn bar says so; unmuting listens again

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
      state.heardCaller = true;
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
    setLangChip(state.lang);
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
    state.heardCaller = true;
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

/** Send the caller's words. `label` shows a tapped button's words instead of the text sent. */
async function sendTurn(text, { token = state.callToken, shown = false, label = null } = {}) {
  if (state.transport === 'socket') {
    // The server echoes it back as the caller's line (with the tapped button's words, if any).
    if (state.sock && text) sendSockText(state.sock, text, label);
    return;
  }
  if (!state.callId || token !== state.callToken) return;
  state.turnToken += 1;
  state.voice?.cancelRecord?.();
  state.voice?.stopPlayback?.();
  state.synth?.stopPlayback();
  settleOffers();
  if (!shown) {
    if (text) addLine('caller', label || text, label ? 'en' : state.lang);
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

/* ---------- the call over the voice socket ---------- */

async function voiceSession(body) {
  return api('/api/voice/sessions', { method: 'POST', body });
}

const SOCKET_PHASE = { listening: 'listening', processing: 'thinking', speaking: 'speaking', holding: 'transfer', with_person: 'connected' };

/**
 * A call over the voice socket. public/voice-client.js does the audio (the
 * agent's voice, the microphone, talking over it, hold music, the person's
 * line); this keeps his call screen in step with its events.
 */
async function startSocketCall({ ringId = null, typing = false, ask = null } = {}) {
  closeSheet();
  const token = ++state.callToken;
  state.turnToken += 1;
  if (state.voice) state.voice.stop();
  state.voice = null;
  state.transport = 'socket';
  state.callId = null;
  resetCallScreen();
  setMuted(false);
  state.startLang = state.lang;
  chooseLanguage(state.lang);
  state.listenMode = typing ? 'typing' : 'socket';
  state.speakMode = 'socket';
  setPhase('connecting');
  startTimer();
  setScreen('call');
  setLangChip(state.lang);
  if (typing) openKeyboard(true);

  // One record per call: the reply lines by generation, the caller's lines by turn,
  // the latest view of the call from the server, and what the screen already showed.
  const s = { token, call: null, ready: false, lines: new Map(), said: new Map(), view: null, offerKey: null, handedOver: false, level: 0, label: null, ask, hold: null };
  state.sock = s;
  const live = () => token === state.callToken && state.sock === s;
  const on = (fn) => (m) => {
    if (!live()) return;
    try {
      fn(m || {});
    } catch (err) {
      console.warn('Call screen:', err);
    }
  };
  try {
    s.call = await window.CarfixVoice.connect({
      session: () => voiceSession(ringId ? { ringId, lang: state.lang } : { lang: state.lang }),
      role: 'customer',
      lang: state.lang,
      dev: Boolean(window.CarfixDevPanel && window.CarfixDevPanel.enabled), // ?dev=1
      on: {
        dev: (m) => window.CarfixDevPanel && window.CarfixDevPanel.add(m),
        ready: on(() => onSockReady(s)),
        state: on((m) => onSockState(s, m.value)),
        say: on((m) => onSockSay(s, m)),
        partial: on((m) => onSockCaller(s, m, false)),
        final: on((m) => onSockCaller(s, m, true)),
        lane: on((m) => onSockLane(s, m)),
        hold: on((m) => onSockHold(s, m)),
        call: on((m) => onSockView(s, m.view)),
        resumed: on((m) => onSockResumed(s, m.from)),
        level: (m) => {
          s.level = Number(m && m.level) || 0;
        },
        error: on((e) => onSockError(s, e)),
        ended: on((e) => onSockEnded(s, e, { ringId, typing, ask })),
      },
    });
  } catch (err) {
    // on.ended has already shown why (or fallen back to the plain requests).
    if (live() && !s.ended) onSockEnded(s, { reason: err.code || 'connection_lost' }, { ringId, typing, ask });
    return;
  }
  if (!live()) return s.call.hangUp();
  if (typing || state.muted) s.call.mute(true);
}

function onSockReady(s) {
  s.ready = true;
  addLine('note', state.listenMode === 'typing' ? 'Type your reply below.' : 'Speak in your own words. You can talk over the assistant at any time.');
}

function onSockState(s, value) {
  const phase = SOCKET_PHASE[value];
  if (!phase) return;
  if (value === 'processing') showTyping();
  else hideTyping();
  if (value === 'holding' && !s.handedOver && s.view) showSockHandover(s, s.view);
  if (value === 'with_person') return sockJoined();
  if (state.phase === 'connected' && value === 'listening') return; // the person has the line; the agent is not listening
  setPhase(phase);
  // A thing to say as soon as the agent answers ("I want to talk to a person").
  if (value === 'listening' && s.ask && s.call) {
    const ask = s.ask;
    s.ask = null;
    sendSockText(s, ask.text, ask.label);
  }
}

/** The agent's words: several `say`s with one genId are one reply, appended to one line. */
function onSockSay(s, m) {
  const text = (m.clauses || []).map((c) => c.text).join(' ').trim();
  if (!text) return;
  state.lastSaid = text;
  if (m.lang) setLangChip(m.lang);
  const line = s.lines.get(m.genId);
  if (line && line.isConnected) {
    line.textContent = `${line.textContent} ${text}`.trim();
    scrollCaptions();
  } else {
    hideTyping();
    s.lines.set(m.genId, addLine('assistant', text, m.lang));
    if (s.lines.size > 40) s.lines.delete(s.lines.keys().next().value);
  }
  if (s.offerView) showSockOffer(s);
}

function showSockOffer(s) {
  clearTimeout(s.offerTimer);
  const view = s.offerView;
  s.offerView = null;
  if (view && state.sock === s && !s.ended) addOffer(view);
}

/** The caller's words: each `partial`/`final` carries the whole turn so far, so the line is replaced. */
function onSockCaller(s, m, done) {
  if (m.text == null) return;
  const sent = s.label && done && m.source === 'typed' && m.text === s.label.text ? s.label : null;
  if (sent) s.label = null;
  let line = s.said.get(m.turnSeq);
  if (!line || !line.isConnected) {
    if (!m.text && !sent) return;
    settleOffers();
    line = addLine('caller pending', '', m.lang);
    s.said.set(m.turnSeq, line);
    if (s.said.size > 40) s.said.delete(s.said.keys().next().value);
  }
  line.textContent = sent ? sent.label : m.text;
  if (sent) line.lang = 'en';
  else if (m.lang) line.lang = m.lang;
  if (done) {
    line.classList.remove('pending');
    state.heardCaller = true;
  } else if (state.phase === 'listening') setPhase('hearing');
  scrollCaptions();
}

/** Who listens and who speaks: the browser's own recognition, or typing, when the server cannot listen. */
function onSockLane(s, m) {
  if (m.reason && VOICE_NOTICES[m.reason] && !state.voiceNoticeShown) {
    state.voiceNoticeShown = true;
    notice(VOICE_NOTICES[m.reason]);
    addLine('note switch', VOICE_NOTICES[m.reason]);
    refreshLimits();
  }
  const recognition = 'SpeechRecognition' in window || 'webkitSpeechRecognition' in window;
  if (m.listen === 'client' && !recognition && state.listenMode !== 'typing') {
    state.listenMode = 'typing';
    openKeyboard(true);
    notice('This browser cannot listen. Type your replies, or open the page in Chrome or Edge to speak.');
  }
}

/** The server's view of the call: the "Book this visit?" card, and the handover. */
function onSockView(s, view) {
  if (!view || typeof view !== 'object') return;
  s.view = view;
  state.callId = view.callId || state.callId;
  state.lastAgent = view;
  if (view.lang) rememberLanguage(view.lang);
  if (view.status === 'in_progress' && view.step === 'choose' && view.offer) {
    const key = JSON.stringify(view.offer);
    if (key !== s.offerKey) {
      s.offerKey = key;
      settleOffers();
      // The card goes under the sentence that offers it, which comes a moment after the view.
      s.offerView = view;
      clearTimeout(s.offerTimer);
      s.offerTimer = setTimeout(() => showSockOffer(s), 800);
    }
  } else if (view.step !== 'choose') settleOffers();
  if (view.status === 'handoff' && !s.handedOver) showSockHandover(s, view);
}

function showSockHandover(s, view) {
  s.handedOver = true;
  settleOffers();
  if (view.handoffReason === 'turn_limit') popup('This demo call reached its limit of replies, so it is being handed to a person. Start a new call to try again.', 'Call limit reached');
  addHandover(view);
  state.waitingFor = view.callId; // a booking the desk makes for this call opens "You're booked"
}

/** Waiting for a person: hold music plays (the client does it); the card says where they are. */
function onSockHold(s, m) {
  s.hold = m.state;
  if (m.state === 'waiting') {
    if (!s.handedOver && s.view) showSockHandover(s, s.view);
    setPhase('transfer');
    const sub = $('handoverSub');
    if (sub && !$('handover')?.classList.contains('live')) {
      const urgent = s.view && s.view.handoffReason === 'emergency';
      const place = m.position > 1 ? `You're number ${m.position} in line.` : "You're next in line.";
      sub.textContent = urgent
        ? `${place} If you are on the road, move somewhere safe and switch on your hazard lights. The team can see what you told us.`
        : `${place} Stay on the line: they can see what you told us. If nobody is free, we'll call you back.`;
    }
  } else if (m.state === 'connected') sockJoined();
}

/** A person from the desk is on the line now. */
function sockJoined() {
  hideTyping();
  settleOffers();
  if (!$('handover') && state.sock && state.sock.view) addHandover(state.sock.view);
  setPhase('connected');
  $('handover')?.classList.add('live');
  if ($('handoverTitle')) $('handoverTitle').textContent = `You're with the ${state.cfg.brand} team`;
  if ($('handoverSub')) $('handoverSub').textContent = "You're talking to a person now. They can see everything you told us.";
}

function onSockResumed(s, from) {
  const text =
    from === 'other_device'
      ? 'You moved this call to this phone. Carrying on where you were.'
      : from === 'server_restart'
        ? 'The call dropped on our side. Picking up where we were.'
        : 'We got cut off. Picking up where we were.';
  addLine('note', text);
}

function onSockError(s, e) {
  if (e.code === 'no_microphone' || e.code === 'stt_unavailable') {
    state.listenMode = 'typing';
    openKeyboard(true);
    notice(e.message);
    setLangChip(state.lang);
    return;
  }
  if (e.code === 'audio_blocked') return notice('Tap the screen to hear the assistant.');
  if (e.code === 'tts_failed' || e.code === 'tts_unavailable') return; // the browser's voice takes over by itself
}

function sendSockText(s, text, label = null) {
  if (!s.call || !s.ready) return false;
  s.label = label ? { text, label } : null;
  settleOffers();
  return s.call.sendText(text);
}

/** True (and counted) when an automatic rejoin is still allowed: at most 2 in 60 s. */
let rejoins = [];
function autoRejoin() {
  const now = Date.now();
  rejoins = rejoins.filter((t) => now - t < 60_000);
  if (rejoins.length >= 2 || navigator.onLine === false) return false;
  rejoins.push(now);
  return true;
}

/** How a socket call ended: the same screens as before, from the server's reason and its last view. */
function onSockEnded(s, e, again) {
  if (s.ended) return;
  s.ended = true;
  const reason = e.reason || 'ended';
  // The socket never opened at all (a network that blocks it): this page uses the plain requests from now on.
  if (!s.ready && reason === 'connection_lost' && navigator.onLine !== false) {
    state.socketFailed = true;
    state.sock = null;
    return startHttpCall(again);
  }
  state.sock = null;
  hideTyping();
  openKeyboard(false);
  stopTimer();
  setPhase('ended');
  const view = s.view || state.lastAgent || {};
  state.lastAgent = view;
  refreshLimits();
  loadBookings({ quiet: true });
  if (!s.ready) {
    return showEnded({
      iconName: 'phoneOff',
      tone: 'red',
      title: "The call couldn't start",
      sub: reason === 'server_busy' ? 'Too many calls right now. Try again in a few seconds.' : 'We could not reach CarFix. Check your internet, then try again.',
      primary: { label: 'Try again', icon: 'phone', run: () => startCall() },
      secondary: DONE,
    });
  }
  const number = state.customer && state.customer.phone;
  switch (reason) {
    case 'booked':
      if (view.booking) return showBooked(view);
      break;
    case 'not_served':
      return showNotServed(view);
    case 'done':
      if (view.kind === 'reminder') return finish({ ...view, status: 'done', languageId: view.lang });
      break;
    case 'callback':
      return showEnded({
        iconName: 'users',
        tone: 'amber',
        title: 'The team will call you back',
        sub: `Nobody on our team was free, so they'll call you on ${phoneText(number)} as soon as someone is. What you told us is saved.`,
        soFar: view,
        primary: DONE,
      });
    case 'no_desk':
      return showEnded({ iconName: 'users', tone: 'amber', title: 'Please call us again later', sub: 'Nobody on our team was free. What you told us is saved.', soFar: view, primary: CALL_AGAIN, secondary: DONE });
    case 'desk_ended':
      return showEnded({ iconName: 'users', tone: 'green', title: 'Call ended', sub: 'You spoke with the CarFix team. Anything they booked shows in Bookings.', soFar: view, primary: DONE });
    case 'replaced':
      return showEnded({ iconName: 'phone', title: 'This call moved to another phone', sub: 'You called from another device, so the call carries on there.', soFar: view, primary: DONE });
    case 'server_restart':
    case 'server_shutdown':
    case 'connection_lost':
      // The server keeps the call (2 minutes for a dropped line, 10 for a restart): call back in by
      // ourselves, twice at most in a minute, and the assistant picks up where it stopped.
      if (view.status !== 'booked' && autoRejoin()) {
        showEnded({ iconName: 'phone', tone: 'amber', title: 'Reconnecting…', sub: 'The line dropped. Getting you back to the same call.', soFar: view, primary: DONE });
        setTimeout(() => startCall(again && again.typing ? { typing: true } : {}), 1500);
        return null;
      }
      return showEnded({
        iconName: 'phoneOff',
        tone: 'amber',
        title: 'The call cut off',
        sub: `The line dropped at ${duration(Date.now() - state.startedAt)}. Nothing is lost: we kept what you told us.`,
        soFar: view,
        soFarNote: reason === 'connection_lost' ? 'Call again within 2 minutes and the assistant picks up from here.' : 'Call again within 10 minutes and the assistant picks up from here.',
        primary: { label: 'Call again', icon: 'phone', run: () => startCall() },
        secondary: { label: 'Type instead', icon: 'keys', run: () => startCall({ typing: true }) },
      });
    case 'hangup':
    case 'caller_done':
      if (view.booking) return showBooked(view);
      return showEnded({ title: 'Call ended', sub: 'Nothing was booked. Call again any time; it takes about a minute.', soFar: view, primary: CALL_AGAIN, secondary: DONE });
    default:
  }
  if (view.booking) return showBooked(view);
  if (view.status === 'handoff') return transferNoAnswer();
  return finish({ ...view, status: view.status === 'in_progress' ? 'abandoned' : view.status || 'abandoned', languageId: view.lang });
}

/* ---------- how a call ends ---------- */

const OUTCOME = {
  kept: () => ['Visit confirmed', 'Your visit stays as booked. See you then.'],
  moved: () => ['Visit moved', 'The new time is on your booking.'],
  cancelled: () => ['Visit cancelled', 'Nothing to pay. Call us any time you need us.'],
  none: () => ['Call ended', 'Nothing was changed. Your visit stays as booked.'],
};

/** The screen after a call that did not end in a booking. */
function showEnded({ iconName = 'phone', tone = '', title, sub, soFar = null, soFarNote = '', primary, secondary = null }) {
  $('endedStep').replaceChildren();
  $('endedWhen').textContent = state.startedAt ? `Call ended · ${duration(Date.now() - state.startedAt)}` : 'Call ended';
  $('endedIcon').className = `icon-tile ${tone}`;
  $('endedIcon').replaceChildren(icon(iconName, 28));
  $('endedTitle').textContent = title;
  $('endedSub').textContent = sub;
  const items = soFar
    ? [soFar.job && soFar.job.name, soFar.car && given(soFar.car.name) && soFar.car.name, soFar.area && given(soFar.area.name) && [soFar.area.name, soFar.area.city].filter(Boolean).join(', ')].filter(Boolean)
    : [];
  $('soFar').hidden = !items.length;
  $('soFarList').replaceChildren(...items.map((t) => el('li', {}, icon('check', 18), el('span', { text: cap(t) }))));
  $('soFarNote').textContent = soFarNote;
  const set = (button, spec) => {
    button.hidden = !spec;
    if (!spec) return;
    button.replaceChildren(...(spec.icon ? [icon(spec.icon, 18)] : []), spec.label);
    button.onclick = spec.run;
  };
  set($('endedPrimary'), primary);
  set($('endedSecondary'), secondary);
  setScreen('ended');
}

const goHome = () => {
  renderHome();
  setScreen('home');
};
const CALL_AGAIN = { label: 'Call again', icon: 'phone', run: () => startCall() };
const DONE = { label: 'Done', run: goHome };

function finish(agent) {
  openKeyboard(false);
  rememberLanguage(agent.languageId);
  if (state.voice) state.voice.stop(); // release the microphone
  state.lastAgent = agent;
  if (agent.status === 'handoff') return showTransfer(agent);
  setPhase('ended');
  stopTimer();
  refreshLimits();
  loadBookings({ quiet: true });
  if (agent.status === 'booked') return showBooked(agent);
  if (agent.status === 'not_served') return showNotServed(agent);
  if (agent.kind === 'reminder') {
    const [title, sub] = (OUTCOME[agent.outcome] || OUTCOME.none)();
    return showEnded({
      iconName: 'cal',
      tone: 'green',
      title,
      sub,
      primary: agent.reminderFor ? { label: 'See the booking', run: () => openBooking(agent.reminderFor) } : DONE,
      secondary: agent.reminderFor ? DONE : null,
    });
  }
  showEnded({
    title: 'No booking made',
    sub: "Call again any time, and we'll find a mechanic for you. It takes about a minute.",
    soFar: agent,
    primary: CALL_AGAIN,
    secondary: DONE,
  });
}

function showNotServed(agent) {
  const city = (agent.area && (agent.area.city || (given(agent.area.name) && agent.area.name))) || null;
  $('nsWhen').textContent = `Call ended · ${duration(Date.now() - state.startedAt)}`;
  $('nsTitle').textContent = city ? `We're not in ${city} yet` : "We're not in your city yet";
  const known = state.customer && state.customer.phone;
  $('nsForm').hidden = Boolean(known);
  $('nsDone').hidden = !known;
  if (known) $('nsDone').textContent = `We'll message you on ${phoneText(known)} the day we start there.`;
  $('nsSub').textContent = known ? "We're growing city by city." : "We're growing city by city. Leave your number and we'll message you the day we start there.";
  $('nsError').hidden = true;
  setScreen('notserved');
}

async function notServedSave(event) {
  event.preventDefault();
  const input = $('nsPhoneInput');
  $('nsError').hidden = true;
  if (!input.value.trim()) {
    $('nsError').textContent = 'Enter your 10-digit mobile number.';
    $('nsError').hidden = false;
    return;
  }
  $('nsGo').disabled = true;
  try {
    const c = await saveDetails({ phone: input.value.trim() });
    $('nsForm').hidden = true;
    $('nsDone').textContent = `Thanks. We'll message you on ${phoneText(c.phone)} the day we start there.`;
    $('nsDone').hidden = false;
  } catch (err) {
    $('nsError').textContent = err.message;
    $('nsError').hidden = false;
  } finally {
    $('nsGo').disabled = false;
  }
}

/* ---------- handing over to a person ---------- */

/**
 * A handover on the plain-request fallback: there is no line to hold on, so
 * the caller is told at once that the team will call them back (the desk sees
 * it in Needs you as a call to ring back). On the voice socket the caller
 * holds instead (see onSockHold).
 */
function showTransfer(agent) {
  if (agent.handoffReason === 'turn_limit') {
    popup('This demo call reached its limit of replies, so it is being handed to a person. Start a new call to try again.', 'Call limit reached');
  }
  stopPolling();
  state.waitingFor = agent.callId; // a booking the desk makes for this call opens "You're booked"
  setPhase('transfer');
  transferNoAnswer();
}

function transferJoined(again = false) {
  if (state.phase !== 'transfer' && !(again && state.phase === 'connected')) return;
  setPhase('connected');
  $('handover')?.classList.add('live');
  const number = state.customer && state.customer.phone;
  if ($('handoverTitle')) $('handoverTitle').textContent = `You're with the ${state.cfg.brand} team`;
  if ($('handoverSub')) {
    $('handoverSub').textContent = number
      ? `They can see everything you said and are calling you on ${phoneText(number)} now.`
      : 'They can see everything you said and are taking it from here.';
  }
}

/** Nobody on the desk to take it now (or 20 minutes on hold): the team calls back. */
function transferNoAnswer() {
  if (state.phase !== 'transfer') return;
  stopTimer();
  setPhase('ended');
  const number = state.customer && state.customer.phone;
  state.waitingFor = state.lastAgent ? state.lastAgent.callId : null; // a booking for this call opens "You're booked"
  showEnded({
    iconName: 'users',
    tone: 'amber',
    title: 'The team will call you back',
    sub: number
      ? `Nobody on our team was free, so they'll call you on ${phoneText(number)} as soon as someone is. What you told us is saved.`
      : "Nobody on our team was free. Please call us again a little later. What you told us is saved.",
    soFar: state.lastAgent,
    primary: DONE,
    secondary: number ? null : CALL_AGAIN,
  });
}

function endTransfer() {
  const sock = state.sock;
  state.sock = null;
  state.callToken += 1;
  if (sock && sock.call) sock.call.hangUp();
  stopPolling();
  stopTimer();
  setPhase('ended');
  showEnded({ iconName: 'users', title: 'Call ended', sub: 'Your details are with the team.', soFar: state.lastAgent, primary: DONE });
}

function hangUp({ quiet = false } = {}) {
  state.callToken += 1;
  state.turnToken += 1;
  hideTyping();
  const sock = state.sock;
  state.sock = null;
  if (sock && sock.call) sock.call.hangUp();
  if (state.voice) state.voice.stop();
  state.synth?.stopPlayback();
  stopTimer();
  stopPolling();
  openKeyboard(false);
  setPhase('ended');
  if (state.callId && state.transport === 'http') api('/api/call/hangup', { method: 'POST', body: { callId: state.callId } }).catch(() => {});
  if (quiet) return;
  loadBookings({ quiet: true });
  // Booked earlier on this call (then hung up at "anything else?"): the booking, not "nothing booked".
  if (state.lastAgent && state.lastAgent.booking) return showBooked(state.lastAgent);
  showEnded({ title: 'Call ended', sub: 'Nothing was booked. Call again any time; it takes about a minute.', soFar: state.lastAgent, primary: CALL_AGAIN, secondary: DONE });
}

/** The line dropped (or the call never started): say what happened and how to carry on. */
function fail(err) {
  if (state.voice) state.voice.stop();
  hideTyping();
  stopTimer();
  stopPolling();
  setPhase('ended');
  console.warn('Call failed:', err);
  if (!state.callId || err.status === 429 || err.status === 403) {
    return showEnded({
      iconName: 'phoneOff',
      tone: 'red',
      title: "The call couldn't start",
      sub: err.status ? err.message : 'We could not reach CarFix. Check your internet, then try again.',
      primary: { label: 'Try again', icon: 'phone', run: () => startCall() },
      secondary: DONE,
    });
  }
  showEnded({
    iconName: 'phoneOff',
    tone: 'amber',
    title: 'The call cut off',
    sub: `The line dropped at ${duration(Date.now() - state.startedAt)}. Nothing is lost: we kept what you told us.`,
    soFar: state.lastAgent,
    soFarNote: 'Call again and the assistant picks up from here.',
    primary: { label: 'Call again', icon: 'phone', run: () => startCall({ resume: true }) },
    secondary: { label: 'Type instead', icon: 'keys', run: () => startCall({ resume: true, typing: true }) },
  });
}

/* ---------- the turn bar's wave ---------- */

function startWave() {
  const bars = [...$('wave').children];
  const shape = [0.35, 0.55, 0.8, 0.6, 1, 0.7, 0.95, 0.6, 0.8, 0.5, 0.35];
  let level = 0;
  const frame = (now) => {
    requestAnimationFrame(frame);
    if (phone.dataset.screen !== 'call') return;
    // Moving bars mean a live voice: ours speaking, or the microphone open.
    const active = state.phase === 'speaking' || (['listening', 'hearing'].includes(state.phase) && !state.muted && state.listenMode !== 'typing');
    const raw = !active ? 0 : state.transport === 'socket' ? Math.min(1, (state.sock ? state.sock.level : 0) * 4) : state.voice ? state.voice.level() : 0;
    level += (raw - level) * 0.3;
    const t = now / 1000;
    bars.forEach((bar, i) => {
      const idle = active && !reducedMotion ? 0.22 + 0.16 * Math.sin(t * 5 + i * 0.9) : 0.12;
      const amp = Math.min(1, Math.max(idle, level * 1.6));
      bar.style.height = `${Math.round(8 + 34 * amp * shape[i])}px`;
    });
  };
  requestAnimationFrame(frame);
}

/* ---------- set-up ---------- */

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
  const showStatus = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname) || new URLSearchParams(location.search).has('status');
  $('engines').hidden = !showStatus;
  $('engines').replaceChildren(
    ...(showStatus ? items.map(([label, value, mode]) => el('li', { class: mode !== 'on' ? mode : null }, `${label} `, el('b', { text: value }))) : []),
  );
}

/** The next call greets in the language of the last one. */
function rememberLanguage(id) {
  if (!id || !state.cfg.languages.some((l) => l.id === id)) return;
  state.lang = id;
  save(LANG_KEY, id);
}

function tickClock() {
  $('clock').textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?[AP]M$/i, '');
}

function wire() {
  // home
  $('callBtn').addEventListener('click', () => startCall());
  $('homeBookings').addEventListener('click', openBookings);
  $('homeAccount').addEventListener('click', openAccount);
  $('homeSignIn').addEventListener('click', () => openNumber());

  // the call
  $('endBtn').addEventListener('click', () => (['transfer', 'connected'].includes(state.phase) ? endTransfer() : state.phase === 'ended' ? goHome() : hangUp()));
  $('muteBtn').addEventListener('click', () => setMuted(!state.muted));
  $('keyboardBtn').addEventListener('click', () => openKeyboard($('typeForm').hidden));
  $('langChip').addEventListener('click', toggleLangMenu);
  $('turn').addEventListener('click', () => {
    if (state.transport === 'socket') {
      if (state.phase === 'speaking') state.sock?.call?.interrupt(); // like talking over it
      else if (state.muted) setMuted(false);
      return;
    }
    if (state.phase === 'speaking') {
      state.skipReply = true;
      state.voice?.stopPlayback?.();
      state.synth?.stopPlayback();
    } else if (state.muted && ['listening', 'hearing', 'paused'].includes(state.phase)) {
      setMuted(false);
    } else if (state.phase === 'hearing') {
      state.voice?.finishNow?.(); // "I'm done": send what was said
    } else if (state.phase === 'paused') {
      listen(state.callToken);
    }
  });
  $('typeForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $('typeInput').value.trim();
    if (state.transport === 'socket') {
      // On the socket typing works on hold and with a person too (they see it).
      if (!text || !state.sock || !state.sock.ready || ['ended', 'idle'].includes(state.phase)) return;
      $('typeInput').value = '';
      sendSockText(state.sock, text);
      return;
    }
    if (!text || !state.callId || ['thinking', 'connecting', 'ended', 'idle', 'transfer', 'connected'].includes(state.phase)) return;
    $('typeInput').value = '';
    sendTurn(text);
  });

  // after the call
  $('bookedDone').addEventListener('click', goHome);
  $('endedClose').addEventListener('click', goHome);
  $('nsClose').addEventListener('click', goHome);
  $('nsForm').addEventListener('submit', notServedSave);
  $('nsPerson').addEventListener('click', talkToPerson);
  $('micCancel').addEventListener('click', goHome);
  $('micRetry').addEventListener('click', () => startCall());
  $('micType').addEventListener('click', () => startCall({ typing: true }));

  // the exact spot
  $('spotBack').addEventListener('click', leaveSpot);
  $('spotLocate').addEventListener('click', locateForSpot);
  $('spotForm').addEventListener('submit', saveSpot);

  // bookings
  $('bookingsBack').addEventListener('click', goHome);
  $('bookingsCall').addEventListener('click', () => startCall());
  $('bookingBack').addEventListener('click', openBookings);
  $('bookingHelp').addEventListener('click', talkToPerson);

  // your details, sign in
  $('accountBack').addEventListener('click', goHome);
  $('accountPerson').addEventListener('click', talkToPerson);
  $('signOut').addEventListener('click', signOut);
  $('signInBack').addEventListener('click', goHome);
  $('signInForm').addEventListener('submit', signIn);

  // calls from CarFix
  $('ringAnswer').addEventListener('click', answerRing);
  $('ringDecline').addEventListener('click', declineRing);

  // Back from the background: catch up on anything missed.
  document.addEventListener('visibilitychange', () => !document.hidden && loadBookings());
  setInterval(() => !document.hidden && loadBookings(), 15000);
}

function buildFields() {
  const ns = phoneField('nsPhoneInput');
  $('nsPhone').replaceWith(ns.node);
  const si = phoneField('signInPhoneInput');
  $('signInPhone').replaceWith(si.node);
}

async function init() {
  fillIcons();
  buildFields();
  wire();
  tickClock();
  setInterval(tickClock, 30 * 1000);
  startWave();
  try {
    state.cfg = await api('/api/config');
  } catch {
    notice('Could not load the app settings. Check that the server is running, then reload the page.');
    $('callBtn').disabled = true;
    setScreen('home');
    return;
  }
  document.title = state.cfg.brand;
  document.querySelectorAll('.brand-name').forEach((n) => (n.textContent = state.cfg.brand));
  chooseLanguage(state.lang);
  showEngines();
  if (state.token) {
    await loadBookings({ quiet: true });
    if (state.token) connectEvents();
  }
  renderHome();
  // The number comes first: no account on this phone yet, the number screen.
  if (!state.token) return openNumber();
  if (phone.dataset.screen === 'loading') setScreen('home');
}

init();
