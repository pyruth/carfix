/*
  CarFix mechanic app.
  A mechanic signs in with their own email and password (staff-session.js),
  sees their own jobs and moves each one along: accept it, on my way, I've
  arrived (or the customer is not here), the final price, done. Or "I can't
  make it": the job stays on this list and the desk gives it to someone else
  (POST .../accept {accept: false, reason}).
  The server says "your jobs changed" over server-sent events; this screen then
  fetches the jobs again. It also refetches every 10 seconds as a fallback.

  Customer data only ever reaches the page through textContent (see h()).
*/

import { staffSession, staffHeaders, staffQuery, staffSignIn, staffSignOut, staffResume, forget } from './staff-session.js';

const MAX_LINES = 8; // the server keeps at most 8 lines of a final price
const MAX_AMOUNT = 500000;
const POLL_MS = 10000;
const DEBOUNCE_MS = 250;

const $ = (id) => document.getElementById(id);
const money = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
const rupees = (n) => `₹${money.format(Math.round(Number(n) || 0))}`;
const cap = (text) => (text ? text.charAt(0).toUpperCase() + text.slice(1) : '');
const enc = encodeURIComponent;

/** The signed-in mechanic, from the sign-in kept in this tab. */
function readMe() {
  const session = staffSession();
  return session && session.role === 'mechanic' && session.mechanicId ? { id: session.mechanicId, firstName: session.displayName || null } : null;
}

/* ---------- state ---------- */

const state = {
  config: null,
  me: readMe(), // { id, firstName }
  card: null, // the mechanic, from /jobs
  jobs: null, // null until the first load
  loadError: '',
  screen: 'boot',
  listScroll: 0,
};

const freshUi = (jobId = null) => ({
  jobId,
  editing: false, // revising a price already sent (quoted / declined)
  confirming: null, // 'done' while the in-page "are you sure?" is open
  busy: false,
  error: '',
  lines: null, // [{ label, amount }] while the price form is open; amount is the typed text
  talkOpen: false,
  reason: '', // "can't make it": why, typed before handing the job back
  notHereNote: '', // "customer not here": what happened, typed before sending
  priceReason: '', // why the final price is far above the range told on the call
  needReason: false, // the server asked for a reason (400 reason_needed)
});
let ui = freshUi();

/* ---------- small DOM helper: strings become text, never HTML ---------- */

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key === 'value') el.value = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  for (const kid of kids.flat(Infinity)) {
    if (!keep(kid)) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

// `cond && el` leaves null, false or '' behind: drop them (never write "null" on the screen).
const keep = (kid) => kid != null && kid !== false && kid !== '';

/** Replace an element's children, skipping the empty bits. */
function fill(el, ...kids) {
  el.replaceChildren(...kids.flat(Infinity).filter(keep));
}

// Fixed icon markup (no data in it), so innerHTML is safe here.
const ICONS = {
  phone:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z"/></svg>',
  map: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/></svg>',
  alert: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M10 6 8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/></svg>',
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>',
};
function icon(name, cls = 'icon') {
  const span = h('span', { class: cls, 'aria-hidden': 'true' });
  span.innerHTML = ICONS[name];
  return span;
}

/* ---------- talking to the server ---------- */

async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: {
        ...staffHeaders(),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch {
    const err = new Error("Can't reach CarFix. Check your internet and try again.");
    err.offline = true;
    throw err;
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Something went wrong (${res.status}). Try again.`);
    err.status = res.status;
    err.code = data && data.code;
    throw err;
  }
  return data || {};
}

/** The sign-in ended (or is not this mechanic's): sign in again. Returns true when handled. */
function handleAuth(err) {
  if (!err || (err.status !== 401 && err.status !== 403)) return false;
  signOut(err.status === 403 ? 'That account cannot open these jobs. Sign in with your own.' : 'Your sign-in has ended. Sign in again.');
  return true;
}

/* ---------- screens and routing (#job/CF1234 is one job; anything else is the list) ---------- */

const SCREENS = ['boot', 'signin', 'jobs', 'job'];
function show(name) {
  for (const s of SCREENS) $(`screen-${s}`).hidden = s !== name;
  state.screen = name;
  $('live').hidden = !(name === 'jobs' || name === 'job');
}

const currentJobId = () => {
  const m = /^#job\/(CF\d{4,8})$/.exec(location.hash);
  return m ? m[1] : null;
};

function route() {
  if (!state.config) return;
  if (!state.me) return showSignin();
  ensureLive();
  const id = currentJobId();
  if (id) {
    if (state.screen === 'jobs') state.listScroll = window.scrollY;
    if (ui.jobId !== id) ui = freshUi(id);
    show('job');
    renderJob(true);
    window.scrollTo(0, 0);
  } else {
    ui = freshUi();
    const fromJob = state.screen === 'job';
    show('jobs');
    renderJobs(true);
    window.scrollTo(0, fromJob ? state.listScroll : 0);
  }
}

window.addEventListener('hashchange', route);

/* ---------- sign in: your own account opens your own jobs ---------- */

function showSignin(message = '') {
  stopLive();
  show('signin');
  $('signin-hint').textContent =
    state.config?.staffAuth === 'email'
      ? 'Use the email and password the owner gave you. Your jobs open right after.'
      : 'On this test server: mechanic1@carfix.demo to mechanic4@carfix.demo, with the team passcode as the password.';
  setError($('signin-error'), message);
  ($('signin-email').value ? $('signin-pass') : $('signin-email')).focus();
}

$('signin-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const email = $('signin-email').value.trim();
  const password = $('signin-pass').value;
  if (!email || !password) return setError($('signin-error'), 'Enter your email and password.');
  const button = $('signin-go');
  button.disabled = true;
  button.textContent = 'Signing in…';
  setError($('signin-error'), '');
  try {
    const session = await staffSignIn(email, password, () => signOut('Your sign-in has ended. Sign in again.'));
    if (session.role !== 'mechanic' || !session.mechanicId) {
      await staffSignOut();
      throw new Error('This is the service desk account. The desk uses /desk.');
    }
    $('signin-pass').value = '';
    state.me = readMe();
    state.card = null;
    state.jobs = null;
    state.loadError = '';
    state.listScroll = 0;
    if (location.hash) location.hash = '';
    route();
    refreshJobs();
  } catch (err) {
    setError($('signin-error'), err.message);
  } finally {
    button.disabled = false;
    button.textContent = 'Sign in';
  }
});

function signOut(message = '') {
  stopLive();
  forget();
  state.me = null;
  state.card = null;
  state.jobs = null;
  if (location.hash) history.replaceState(null, '', location.pathname);
  showSignin(message);
}

$('switch').addEventListener('click', async () => {
  await staffSignOut();
  signOut();
});

/* ---------- live updates ---------- */

const live = { es: null, retry: null, poll: null, debounce: null };

function setLive(mode) {
  const el = $('live');
  el.dataset.state = mode;
  $('live-text').textContent = mode === 'on' ? 'Live' : mode === 'retry' ? 'Reconnecting' : 'Offline';
  el.title = mode === 'on' ? 'Updates arrive by themselves' : 'Checking for updates every 10 seconds';
}

function ensureLive() {
  if (!live.es && !live.retry) startLive();
}

function startLive() {
  stopLive();
  if (!state.me) return;
  const es = new EventSource(`/api/mechanic/${enc(state.me.id)}/events?${staffQuery()}`);
  live.es = es;
  setLive('retry');
  es.onopen = () => {
    if (live.es !== es) return;
    setLive('on');
    refreshJobs(); // catch anything missed while the stream was down
  };
  es.onmessage = () => {
    clearTimeout(live.debounce);
    live.debounce = setTimeout(refreshJobs, DEBOUNCE_MS);
  };
  es.onerror = () => {
    if (live.es !== es) return;
    if (es.readyState === EventSource.CLOSED) {
      // The server refused (the sign-in ended, too many connections): try again later.
      es.close();
      live.es = null;
      setLive('off');
      live.retry = setTimeout(() => {
        live.retry = null;
        if (state.me && (state.screen === 'jobs' || state.screen === 'job')) startLive();
      }, 5000);
    } else {
      setLive('retry'); // the browser reconnects by itself
    }
  };
  live.poll = setInterval(() => {
    if (!document.hidden) refreshJobs();
  }, POLL_MS);
}

function stopLive() {
  if (live.es) live.es.close();
  clearTimeout(live.retry);
  clearTimeout(live.debounce);
  clearInterval(live.poll);
  live.es = live.retry = live.poll = live.debounce = null;
  setLive('off');
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.me) refreshJobs();
});

/* ---------- fetching jobs ---------- */

let fetchSeq = 0;
let discardBefore = 0; // answers to requests sent before our own change are stale
let inflight = null;
let again = false;

function refreshJobs() {
  if (!state.me) return Promise.resolve();
  if (inflight) {
    again = true;
    return inflight;
  }
  inflight = (async () => {
    do {
      again = false;
      await loadJobsOnce();
    } while (again && state.me);
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

async function loadJobsOnce() {
  const mine = ++fetchSeq;
  const id = state.me.id;
  try {
    const data = await api(`/api/mechanic/${enc(id)}/jobs`);
    if (mine < discardBefore || !state.me || state.me.id !== id) return;
    state.loadError = '';
    if (data.mechanic) state.card = data.mechanic;
    setJobs(Array.isArray(data.jobs) ? data.jobs : []);
  } catch (err) {
    if (handleAuth(err)) return;
    if (err.status === 404) return signOut('Your account is not linked to a mechanic. Ask the owner.');
    state.loadError = err.offline ? "Can't reach CarFix right now. Showing what we had; trying again." : err.message;
    renderCurrent();
  }
}

function setJobs(next) {
  const prev = state.jobs;
  noticeChanges(prev, next);
  if (ui.jobId && prev) {
    const before = prev.find((j) => j.id === ui.jobId);
    const after = next.find((j) => j.id === ui.jobId);
    // Someone else moved this job on (the customer approved, the desk cancelled): drop half-done steps.
    if (before && after && before.status !== after.status) ui = { ...freshUi(ui.jobId), talkOpen: ui.talkOpen };
  }
  state.jobs = next;
  renderCurrent();
}

/** Replace one job with the copy the server sent back after our own change. */
function applyJob(job) {
  if (!job || !state.jobs) return;
  const i = state.jobs.findIndex((j) => j.id === job.id);
  if (i >= 0) state.jobs[i] = job;
  else state.jobs.push(job);
}

function renderCurrent() {
  if (state.screen === 'jobs') renderJobs();
  else if (state.screen === 'job') renderJob();
}

/** Tell the mechanic what changed while they were looking elsewhere. */
function noticeChanges(prev, next) {
  if (!prev) return;
  const before = new Map(prev.map((j) => [j.id, j]));
  const after = new Set(next.map((j) => j.id));
  const notes = [];
  let buzz = false;
  for (const j of next) {
    const old = before.get(j.id);
    const who = j.customer?.name || 'The customer';
    if (!old) {
      notes.push(`New job: ${cap(j.slot?.label)}, ${j.area}.`);
      buzz = true;
      continue;
    }
    if (old.status !== j.status && j.status === 'approved') {
      notes.push(`${who} approved ${rupees(j.finalQuote?.total)}. Start the work.`);
      buzz = true;
    } else if (old.status !== j.status && j.status === 'declined') {
      notes.push(`${who} declined the price.`);
      buzz = true;
    }
    if (!old.spot && j.spot) notes.push(`${who} shared the exact spot.`);
    if (old.slot && j.slot && (old.slot.date !== j.slot.date || old.slot.startHour !== j.slot.startHour)) {
      notes.push(`${j.area} job moved to ${j.slot.label}.`);
    }
  }
  for (const j of prev) if (!after.has(j.id)) notes.push(`The ${j.area} job (${j.id}) was cancelled or given to someone else.`);
  if (notes.length) toast(notes.join(' '));
  if (buzz) {
    try {
      navigator.vibrate?.([150, 80, 150]);
    } catch {
      /* no vibration */
    }
  }
}

/* ---------- my jobs ---------- */

const STEPS = {
  booked: { text: 'New job', tone: 'blue' },
  confirmed: { text: 'Customer confirmed', tone: 'blue' },
  on_the_way: { text: 'On the way', tone: 'amber' },
  arrived: { text: 'Arrived: send the price', tone: 'amber' },
  quoted: { text: 'Waiting for approval', tone: 'amber' },
  approved: { text: 'Approved: start work', tone: 'green' },
  declined: { text: 'Price declined', tone: 'red' },
  done: { text: 'Done', tone: 'grey' },
  missed: { text: 'Customer not here', tone: 'red' },
};
const stepOf = (job) => STEPS[job.status] || { text: job.statusText || job.status, tone: 'grey' };
const IN_PROGRESS = ['on_the_way', 'arrived', 'quoted', 'approved', 'declined'];

// Dates are compared in India time, as the server books them.
const istToday = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const startOf = (job) => job.slot?.startsAt || 0;

function sortJobs(jobs) {
  const today = istToday();
  const groups = { today: [], upcoming: [], finished: [] };
  for (const j of jobs) {
    if (j.status === 'done' || j.status === 'missed') groups.finished.push(j);
    else if (IN_PROGRESS.includes(j.status) || (j.slot?.date || '') <= today) groups.today.push(j);
    else groups.upcoming.push(j);
  }
  const active = (j) => (IN_PROGRESS.includes(j.status) ? 0 : 1);
  groups.today.sort((a, b) => active(a) - active(b) || startOf(a) - startOf(b));
  groups.upcoming.sort((a, b) => startOf(a) - startOf(b));
  groups.finished.sort((a, b) => startOf(b) - startOf(a));
  return groups;
}

let lastListSig = '';

function renderJobs(force = false) {
  const sig = JSON.stringify([state.card, state.jobs, state.loadError, istToday()]);
  if (!force && sig === lastListSig) return;
  lastListSig = sig;

  const card = state.card;
  const name = card?.firstName || state.me?.firstName;
  $('me-name').textContent = name ? `Hi ${name}` : 'My jobs';
  $('me-meta').textContent = card ? [card.garage, card.base, `${card.years} yrs`].filter(Boolean).join(' · ') : '';
  setError($('jobs-error'), state.loadError);

  const lists = { today: $('list-today'), upcoming: $('list-upcoming'), finished: $('list-finished') };
  if (!state.jobs) {
    fill(lists.today, h('li', { class: 'empty', text: 'Loading your jobs…' }));
    fill(lists.upcoming);
    fill(lists.finished);
    for (const key of Object.keys(lists)) $(`n-${key}`).hidden = true;
    return;
  }
  const groups = sortJobs(state.jobs);
  const emptyText = {
    today: state.jobs.length ? 'Nothing for today.' : 'No jobs yet. New bookings for you show up here by themselves.',
    upcoming: 'No upcoming jobs.',
    finished: 'No finished jobs yet.',
  };
  for (const [key, list] of Object.entries(lists)) {
    const jobs = key === 'finished' ? groups[key].slice(0, 20) : groups[key];
    const count = $(`n-${key}`);
    count.hidden = !groups[key].length;
    count.textContent = String(groups[key].length);
    fill(list, jobs.length ? jobs.map(jobCard) : h('li', { class: 'empty', text: emptyText[key] }));
  }
}

function jobCard(job) {
  const step = stepOf(job);
  const jobsText = (job.jobs || []).map(cap).join(', ');
  const what = [carName(job), jobsText].filter(Boolean).join(' · ');
  let extra = null;
  if (job.status === 'quoted' && job.finalQuote) extra = h('p', { class: 'job-extra', text: `Price sent: ${rupees(job.finalQuote.total)}` });
  if (job.status === 'approved' && job.finalQuote) extra = h('p', { class: 'job-extra', text: `Approved: ${rupees(job.finalQuote.total)}` });
  const open = job.status !== 'done' && job.status !== 'missed';
  return h(
    'li',
    null,
    h(
      'a',
      { class: 'job-card', href: `#job/${job.id}`, dataset: { tone: step.tone } },
      h('span', { class: 'job-top' }, h('span', { class: 'job-when', text: cap(job.slot?.label) }), chip(step)),
      h('span', { class: 'job-where', text: [job.area, job.customer?.name].filter(Boolean).join(' · ') }),
      what && h('span', { class: 'job-what', text: what }),
      extra,
      open && job.cantMake && h('span', { class: 'flag flag-warn' }, icon('alert'), job.cantMake.urgent ? 'Sent back to the desk: they are finding someone now' : 'Sent back to the desk'),
      open && !job.cantMake && job.acceptedAt === null && h('span', { class: 'flag flag-new' }, icon('alert'), 'New job: accept it'),
      open && !job.spot && job.where !== 'workshop' && h('span', { class: 'flag flag-warn' }, icon('alert'), 'No exact spot yet'),
      open && !job.spot && job.where === 'workshop' && h('span', { class: 'flag flag-warn' }, icon('alert'), 'No pickup spot yet'),
      job.where === 'workshop' && h('span', { class: 'flag', text: 'Workshop job: pick up and drop back' }),
      icon('chevron', 'job-go'),
    ),
  );
}

function chip(step) {
  return h('span', { class: 'chip', dataset: { tone: step.tone }, text: step.text });
}

/* ---------- one job ---------- */

let lastJobSig = '';

function renderJob(force = false) {
  const id = ui.jobId;
  const job = state.jobs ? state.jobs.find((j) => j.id === id) : undefined;
  const sig = JSON.stringify([id, job || null, Boolean(state.jobs), state.loadError]);
  if (!force && sig === lastJobSig) return;
  lastJobSig = sig;

  const focus = captureFocus();
  setError($('job-error'), state.loadError);
  const head = $('job-head');
  const body = $('job-body');
  const work = $('job-work');
  const dock = $('job-dock');

  if (!job) {
    const text = state.jobs
      ? 'This job is not on your list any more. It may have been cancelled or given to another mechanic.'
      : 'Loading the job…';
    fill(head, h('h1', { class: 'head-when', id: 'job-when', text: state.jobs ? 'Job not found' : id || '' }));
    fill(body, h('p', { class: 'lead', text }));
    fill(work);
    fill(dock, state.jobs && h('a', { class: 'btn btn-ghost', href: '#', text: 'Back to my jobs' }));
    return;
  }

  fill(head, jobHead(job));
  fill(work, workCards(job)); // the step in hand comes first
  fill(body, customerCard(job), whereCard(job), carCard(job), saidCard(job), estimateCard(job));
  if (job.status === 'missed' || job.cantMake) body.prepend(job.status === 'missed' ? missedCard(job) : cantMakeCard(job));
  fill(dock, dockFor(job));
  restoreFocus(focus);
}

function jobHead(job) {
  const step = stepOf(job);
  return [
    h('p', { class: 'head-id', text: `Job ${job.id} · ${job.where === 'workshop' ? 'Workshop' : 'Doorstep'}` }),
    h('h1', { class: 'head-when', id: 'job-when', text: cap(job.slot?.label) }),
    h('div', { class: 'head-row' }, chip(step), h('span', { class: 'head-place', text: [job.area, job.city].filter(Boolean).join(', ') })),
    progress(job),
  ];
}

const PROGRESS = ['On the way', 'Arrived', 'Price sent', 'Approved', 'Done'];
const REACHED = { booked: 0, confirmed: 0, on_the_way: 1, arrived: 2, quoted: 3, approved: 4, declined: 4, done: 5 };

function progress(job) {
  const reached = REACHED[job.status] ?? 0;
  const items = PROGRESS.map((label, i) => {
    let cls = i < reached ? 'done' : i === reached ? 'now' : '';
    let text = label;
    if (job.status === 'declined' && i === 3) {
      cls = 'bad';
      text = 'Declined';
    }
    if (job.status === 'done' && i === 3 && job.finalQuote?.status === 'declined') {
      cls = 'bad';
      text = 'Declined';
    }
    return h('li', { class: cls || null, text });
  });
  return h('ol', { class: 'steps', 'aria-label': `Progress: ${stepOf(job).text}` }, items);
}

/** A phone number as a tel: link and as shown: { href, shown }, or nulls. */
function dial(raw) {
  const phone = String(raw || '').replace(/[^\d+]/g, '');
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 10) return { href: `tel:+91${digits}`, shown: `${digits.slice(0, 5)} ${digits.slice(5)}` };
  if (digits.length >= 6) return { href: `tel:${phone.startsWith('+') ? '+' : ''}${digits}`, shown: phone };
  return { href: null, shown: phone };
}

function customerCard(job) {
  const name = job.customer?.name || 'Customer';
  const { href, shown } = dial(job.customer?.phone);
  // The caller named someone else for you to call (a driver, family): their name and number first.
  const c = job.contact;
  const other = c && (c.name || c.phone) ? dial(c.phone) : null;
  return h(
    'section',
    { class: 'card', 'aria-label': 'Customer' },
    h('h2', { class: 'card-title', text: 'Customer' }),
    h('p', { class: 'big-line', text: name }),
    other &&
      h(
        'div',
        { class: 'contact' },
        h('p', { class: 'note note-strong', text: `Call ${c.name || 'the person they named'}${other.shown ? ` on ${other.shown}` : ''} about this visit.` }),
        other.href && h('a', { class: 'btn btn-call', href: other.href }, icon('phone'), `Call ${c.name || other.shown}`),
      ),
    href
      ? [h('p', { class: 'sub num', text: shown }), h('a', { class: other && other.href ? 'btn btn-ghost' : 'btn btn-call', href }, icon('phone'), `Call ${job.customer?.name || 'the customer'}`)]
      : h('p', { class: 'note', text: 'No number: the customer booked in the app.' }),
  );
}

function whereCard(job) {
  const spot = job.spot;
  const place = [job.area, job.city].filter(Boolean).join(', ');
  const hasPin = spot && Number.isFinite(spot.lat) && Number.isFinite(spot.lng);
  let mapsUrl = null;
  if (hasPin) mapsUrl = `https://www.google.com/maps/search/?api=1&query=${spot.lat},${spot.lng}`;
  else if (spot?.address) mapsUrl = `https://www.google.com/maps/search/?api=1&query=${enc([spot.address, job.area, job.city].filter(Boolean).join(', '))}`;

  const facts = [];
  if (spot?.address) facts.push(['Address', spot.address]);
  if (spot?.landmark) facts.push(['Landmark', spot.landmark]);
  if (spot && !spot.address && hasPin) facts.push(['Spot', 'Pin shared on the map']);

  return h(
    'section',
    { class: 'card', 'aria-label': 'Where' },
    h('h2', { class: 'card-title', text: 'Where' }),
    h('p', { class: 'big-line', text: place }),
    job.where === 'workshop' && h('p', { class: 'note note-strong', text: 'Workshop job: pick up the car and drop it back.' }),
    facts.length > 0 && h('dl', { class: 'facts' }, facts.map(([k, v]) => h('div', null, h('dt', { text: k }), h('dd', { text: v })))),
    spot
      ? mapsUrl && h('a', { class: 'btn btn-map', href: mapsUrl, target: '_blank', rel: 'noopener noreferrer' }, icon('map'), 'Open in Maps')
      : h('p', { class: 'flag flag-warn flag-block' }, icon('alert'), 'No exact spot yet. Call the customer before you set off.'),
  );
}

/** "2019 Maruti Swift", or the car alone when no year was said. */
const carName = (job) => (job.car ? (job.carYear ? `${job.carYear} ${job.car}` : job.car) : '');

function carCard(job) {
  const past = Array.isArray(job.carHistory) ? job.carHistory.filter((x) => x && x.text) : [];
  return h(
    'section',
    { class: 'card', 'aria-label': 'Car and job' },
    h('h2', { class: 'card-title', text: 'Car and job' }),
    h('p', { class: 'big-line', text: carName(job) || 'Car not given' }),
    (job.jobs || []).length > 0 && h('ul', { class: 'tags' }, job.jobs.map((name) => h('li', { text: cap(name) }))),
    job.kind === 'inspect' && h('p', { class: 'note', text: 'Inspection first: find the fault, then send the price.' }),
    past.length > 0 &&
      h('div', { class: 'history' }, h('p', { class: 'history-title', text: 'This car, last 12 months' }), h('ul', { class: 'history-list' }, past.map((x) => h('li', { text: cap(x.text) })))),
  );
}

/** "I can't make it" was sent: the job waits on the desk's board. */
function cantMakeCard(job) {
  const c = job.cantMake;
  return h(
    'section',
    { class: 'card card-tone', dataset: { tone: c.urgent ? 'red' : 'amber' }, 'aria-label': 'Sent back to the desk' },
    h('h2', { class: 'card-title', text: 'Sent back to the desk' }),
    h('p', { class: 'big-line', text: c.urgent ? 'The visit is within 3 hours: the desk is finding someone now.' : 'The desk is giving this job to another mechanic.' }),
    c.reason && h('p', { class: 'sub', text: `You said: ${c.reason}` }),
    h('p', { class: 'sub', text: `${cap(job.customer?.name || 'The customer')} keeps the same time.` }),
  );
}

/** The customer was not there when you arrived. */
function missedCard(job) {
  const m = job.missed || {};
  return h(
    'section',
    { class: 'card card-tone', dataset: { tone: 'red' }, 'aria-label': 'Customer not here' },
    h('h2', { class: 'card-title', text: 'Customer not here' }),
    h('p', { class: 'big-line', text: 'Marked as missed. The customer can pick a new time in the app.' }),
    m.feeCharged && m.fee > 0 && h('p', { class: 'note', text: `Visit fee ${rupees(m.fee)} is due.` }),
  );
}

function saidCard(job) {
  const talk = Array.isArray(job.transcript) ? job.transcript.filter((t) => t && t.text) : [];
  const name = job.customer?.name || 'Customer';
  const details = talk.length
    ? h(
        'details',
        { class: 'talk-box', open: ui.talkOpen || null, ontoggle: (e) => (ui.talkOpen = e.currentTarget.open) },
        h('summary', { text: `The whole call (${talk.length} lines)` }),
        h(
          'ol',
          { class: 'talk' },
          talk.map((t) =>
            h(
              'li',
              { dataset: { who: t.who === 'caller' ? 'caller' : 'other' } },
              h('span', { class: 'who', text: t.who === 'caller' ? name : t.who === 'assistant' ? 'CarFix' : cap(t.who || '') }),
              t.text,
            ),
          ),
        ),
      )
    : null;
  return h(
    'section',
    { class: 'card', 'aria-label': 'What the customer said' },
    h('h2', { class: 'card-title', text: 'What the customer said' }),
    job.problem ? h('blockquote', { class: 'quote', text: `“${job.problem}”` }) : h('p', { class: 'sub', text: 'Nothing noted.' }),
    job.summary && job.summary !== job.problem && h('p', { class: 'sub', text: job.summary }),
    job.note && h('p', { class: 'desk-note' }, h('b', { text: 'Note from the desk: ' }), job.note),
    details,
  );
}

function estimateCard(job) {
  const e = job.estimate || {};
  const range = e.low && e.high ? (e.low === e.high ? rupees(e.low) : `${rupees(e.low)} – ${rupees(e.high)}`) : null;
  return h(
    'section',
    { class: 'card', 'aria-label': 'Price told on the call' },
    h('h2', { class: 'card-title', text: 'Price told on the call' }),
    range ? h('p', { class: 'big-line num', text: range }) : h('p', { class: 'sub', text: 'No range was given on the call.' }),
    range && h('p', { class: 'sub', text: 'You set the final price after you see the car.' }),
    e.visitFee > 0 && h('p', { class: 'note', text: `Inspection visit ${rupees(e.visitFee)}: the customer pays it even if they decline the repair.` }),
  );
}

/* ---------- the next step ---------- */

const canPrice = (job) => job.status === 'arrived' || (ui.editing && (job.status === 'quoted' || job.status === 'declined'));

function workCards(job) {
  const q = job.finalQuote;
  const who = job.customer?.name || 'the customer';
  if (canPrice(job)) return [priceForm(job)];
  switch (job.status) {
    case 'quoted':
      return [
        h(
          'section',
          { class: 'card card-tone', dataset: { tone: 'amber' }, 'aria-label': 'Price sent' },
          h('h2', { class: 'card-title', text: 'Price sent' }),
          h('p', { class: 'big-line', text: `Waiting for ${who} to approve ${rupees(q?.total)}` }),
          h('p', { class: 'sub', text: 'They approve it on their phone. This screen changes by itself.' }),
          bill(q),
        ),
      ];
    case 'approved':
      return [
        h(
          'section',
          { class: 'card card-tone', dataset: { tone: 'green' }, 'aria-label': 'Price approved' },
          h('h2', { class: 'card-title', text: 'Approved' }),
          h('p', { class: 'big-line' }, icon('check', 'icon icon-go'), `${cap(job.customer?.name || 'The customer')} approved ${rupees(q?.total)}. Start the work.`),
          bill(q),
        ),
      ];
    case 'declined':
      return [
        h(
          'section',
          { class: 'card card-tone', dataset: { tone: 'red' }, 'aria-label': 'Price declined' },
          h('h2', { class: 'card-title', text: 'Customer declined' }),
          h('p', { class: 'big-line', text: `${cap(job.customer?.name || 'The customer')} declined ${rupees(q?.total)}.` }),
          h('p', { class: 'sub', text: 'Send a new price, or close the job.' }),
          job.estimate?.visitFee > 0 && h('p', { class: 'note', text: `The inspection visit (${rupees(job.estimate.visitFee)}) is still due.` }),
          bill(q),
        ),
      ];
    case 'done':
      return [
        h(
          'section',
          { class: 'card card-tone', dataset: { tone: 'grey' }, 'aria-label': 'Job done' },
          h('h2', { class: 'card-title', text: 'Job done' }),
          h(
            'p',
            { class: 'big-line' },
            icon('check', 'icon icon-go'),
            q?.status === 'approved' ? `Finished at ${rupees(q.total)}.` : q?.status === 'declined' ? 'Closed: the customer declined the repair.' : 'Finished.',
          ),
          q?.status === 'approved' && bill(q),
          q?.status === 'declined' && job.estimate?.visitFee > 0 && h('p', { class: 'note', text: `Inspection visit ${rupees(job.estimate.visitFee)} is due.` }),
        ),
      ];
    default:
      return [];
  }
}

function bill(q) {
  if (!q || !Array.isArray(q.items)) return null;
  return h(
    'ul',
    { class: 'bill' },
    q.items.map((i) => h('li', null, h('span', { text: i.label }), h('span', { class: 'num', text: rupees(i.amount) }))),
    h('li', { class: 'bill-total' }, h('span', { text: 'Total' }), h('span', { class: 'num', text: rupees(q.total) })),
  );
}

function dockFor(job) {
  const who = job.customer?.name || 'the customer';
  const error = ui.error ? h('p', { class: 'error', role: 'alert', text: ui.error }) : null;
  const busy = ui.busy;

  if (ui.confirming === 'notHere') {
    return [
      h(
        'div',
        { class: 'confirm', role: 'group', 'aria-label': 'Customer not here' },
        h('p', { text: `${cap(who)} is not here?` }),
        h('p', { class: 'sub', text: `Call ${who} first. If nobody comes, the visit is marked as missed and ${who} can pick a new time in the app.` }),
        h('input', {
          class: 'input',
          type: 'text',
          maxlength: '200',
          placeholder: 'What happened? (optional)',
          'aria-label': 'What happened (optional)',
          value: ui.notHereNote,
          dataset: { focusKey: 'not-here-note' },
          oninput: (event) => {
            ui.notHereNote = event.target.value;
          },
        }),
        h(
          'div',
          { class: 'btn-row' },
          h('button', { class: 'btn btn-ghost', type: 'button', disabled: busy, onclick: () => setUi({ confirming: null, error: '', notHereNote: '' }) }, 'Not now'),
          h('button', { class: 'btn btn-main', type: 'button', disabled: busy, onclick: () => send(job, 'not-here', { note: ui.notHereNote.trim() }) }, busy ? 'Sending…' : 'Mark as missed'),
        ),
      ),
      error,
    ];
  }

  if (ui.confirming === 'release') {
    return [
      h(
        'div',
        { class: 'confirm', role: 'group', 'aria-label': "Can't make it" },
        h('p', { text: 'Can’t make it to this job?' }),
        h('p', { class: 'sub', text: `It goes back to the desk, who gives it to another mechanic or calls ${who}. ${cap(who)} keeps the same time.` }),
        h('input', {
          class: 'input',
          type: 'text',
          maxlength: '200',
          placeholder: 'Why? (optional)',
          'aria-label': 'Why you cannot make it (optional)',
          value: ui.reason,
          dataset: { focusKey: 'release-reason' },
          oninput: (event) => {
            ui.reason = event.target.value;
          },
        }),
        h(
          'div',
          { class: 'btn-row' },
          h('button', { class: 'btn btn-ghost', type: 'button', disabled: busy, onclick: () => setUi({ confirming: null, error: '', reason: '' }) }, 'Not now'),
          h('button', { class: 'btn btn-main', type: 'button', disabled: busy, onclick: () => send(job, 'accept', { accept: false, reason: ui.reason.trim() }) }, busy ? 'Sending…' : 'Send it back to the desk'),
        ),
      ),
      error,
    ];
  }

  if (ui.confirming === 'done') {
    const closing = job.status === 'declined';
    return [
      h(
        'div',
        { class: 'confirm', role: 'group', 'aria-label': 'Confirm' },
        h('p', { text: closing ? 'Close this job without the repair?' : 'Is the work finished?' }),
        h('p', { class: 'sub', text: closing ? `${cap(who)} sees the job as closed.` : `${cap(who)} sees the job as done.` }),
        h(
          'div',
          { class: 'btn-row' },
          h('button', { class: 'btn btn-ghost', type: 'button', disabled: busy, onclick: () => setUi({ confirming: null, error: '' }) }, 'Not yet'),
          h(
            'button',
            { class: closing ? 'btn btn-main' : 'btn btn-go', type: 'button', disabled: busy, onclick: () => move(job, 'done') },
            busy ? 'Saving…' : closing ? 'Yes, close it' : 'Yes, job done',
          ),
        ),
      ),
      error,
    ];
  }

  if (canPrice(job)) {
    const total = linesTotal();
    return [
      h(
        'button',
        { class: 'btn btn-main', id: 'send-price', type: 'submit', form: 'price-form', disabled: busy },
        busy ? 'Sending…' : sendLabel(total),
      ),
      ui.editing && h('button', { class: 'btn btn-quiet', type: 'button', disabled: busy, onclick: () => setUi({ editing: false, lines: null, error: '' }) }, 'Keep the old price'),
      job.canMarkNotHere && !ui.editing && h('button', { class: 'btn btn-quiet', type: 'button', disabled: busy, onclick: () => setUi({ confirming: 'notHere', error: '' }) }, 'Customer not here'),
      error,
    ];
  }

  // A new job waits for a yes. "I can't make it" sends it back to the desk to give to someone else.
  if (['booked', 'confirmed'].includes(job.status) && job.cantMake) {
    return [
      h('p', { class: 'sub', text: 'You said you can’t make it. The desk is giving it to someone else.' }),
      h('button', { class: 'btn btn-quiet', type: 'button', disabled: busy, onclick: () => send(job, 'accept', { accept: true }) }, busy ? 'Sending…' : 'I can make it after all'),
      error,
    ];
  }
  if (['booked', 'confirmed'].includes(job.status) && job.acceptedAt === null) {
    return [
      h('button', { class: 'btn btn-main', type: 'button', disabled: busy, onclick: () => send(job, 'accept', { accept: true }) }, busy ? 'Sending…' : 'Accept the job'),
      cantMake(busy),
      error,
    ];
  }

  switch (job.status) {
    case 'booked':
    case 'confirmed':
      return [
        h('button', { class: 'btn btn-main', type: 'button', disabled: busy, onclick: () => move(job, 'on_the_way') }, busy ? 'Sending…' : 'On my way'),
        h('button', { class: 'btn btn-quiet', type: 'button', disabled: busy, onclick: () => move(job, 'arrived') }, "Already there? I've arrived"),
        cantMake(busy),
        error,
      ];
    case 'on_the_way':
      return [h('button', { class: 'btn btn-main', type: 'button', disabled: busy, onclick: () => move(job, 'arrived') }, busy ? 'Sending…' : "I've arrived"), error];
    case 'quoted':
      return [
        h('div', { class: 'waiting', role: 'status' }, h('span', { class: 'spin', 'aria-hidden': 'true' }), `Waiting for ${who} to approve ${rupees(job.finalQuote?.total)}`),
        h('button', { class: 'btn btn-quiet', type: 'button', onclick: () => startEditing(job) }, 'Change the price'),
        error,
      ];
    case 'approved':
      return [h('button', { class: 'btn btn-go', type: 'button', onclick: () => setUi({ confirming: 'done', error: '' }) }, icon('check'), 'Mark job done'), error];
    case 'declined':
      return [
        h('div', { class: 'btn-row' },
          h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => setUi({ confirming: 'done', error: '' }) }, 'Close job'),
          h('button', { class: 'btn btn-main', type: 'button', onclick: () => startEditing(job) }, 'New price'),
        ),
        error,
      ];
    case 'done':
    case 'missed':
      return [h('a', { class: 'btn btn-ghost', href: '#' }, 'Back to my jobs')];
    default:
      return [error];
  }
}

function setUi(changes) {
  Object.assign(ui, changes);
  renderJob(true);
}

/* ---------- the final price form ---------- */

const linesFrom = (items) => (items || []).slice(0, MAX_LINES).map((i) => ({ label: String(i.label || ''), amount: i.amount == null ? '' : String(i.amount) }));

function startEditing(job) {
  setUi({ editing: true, confirming: null, error: '', lines: linesFrom(job.finalQuote?.items || job.draft) });
  focusLine(0, 'amount');
}

function ensureLines(job) {
  if (!ui.lines || !ui.lines.length) ui.lines = linesFrom(job.draft);
  if (!ui.lines.length) ui.lines = [{ label: '', amount: '' }];
}

const amountOf = (line) => {
  const n = Number(String(line.amount).replace(/\D/g, ''));
  return Number.isFinite(n) ? n : 0;
};
const linesTotal = () => (ui.lines || []).reduce((sum, l) => sum + amountOf(l), 0);
const sendLabel = (total) => (total > 0 ? `Send ${rupees(total)} to customer` : 'Send price to customer');

function priceForm(job) {
  ensureLines(job);
  const revising = job.status !== 'arrived';
  const rows = ui.lines.map((line, i) => lineRow(line, i));
  return h(
    'form',
    { class: 'card price', id: 'price-form', novalidate: true, autocomplete: 'off', 'aria-label': 'Final price', onsubmit: (e) => (e.preventDefault(), sendPrice(job)) },
    h('h2', { class: 'card-title', text: revising ? 'New price' : 'Final price' }),
    h('p', { class: 'sub', text: revising ? 'Change the lines and send again. The customer approves on their phone.' : 'Check the car, then fix each line. The customer approves on their phone before you start.' }),
    h('ol', { class: 'lines', id: 'lines' }, rows),
    h(
      'button',
      { class: 'btn btn-add', type: 'button', disabled: ui.lines.length >= MAX_LINES || ui.busy, onclick: addLine },
      icon('plus'),
      ui.lines.length >= MAX_LINES ? `${MAX_LINES} lines at most` : 'Add a line',
    ),
    h('div', { class: 'total-row' }, h('span', { text: 'Total' }), h('output', { id: 'price-total', class: 'num', text: rupees(linesTotal()) })),
    reasonField(job),
  );
}

/** Above this total the customer is told why (the top of the range told on the call, plus 25%). */
const needsReason = (job, total = linesTotal()) => ui.needReason || (Number.isFinite(job.priceReasonAbove) && job.priceReasonAbove > 0 && total > job.priceReasonAbove);

function reasonField(job) {
  const show = needsReason(job);
  return h(
    'label',
    { class: 'field reason', id: 'price-reason', hidden: !show },
    h('span', { class: 'field-label', text: 'Why is it higher?' }),
    h('span', { class: 'sub', text: `Over ${rupees(job.priceReasonAbove)}, well above the price told on the call. The customer sees your reason.` }),
    h('textarea', {
      class: 'input',
      rows: '2',
      maxlength: '200',
      placeholder: 'For example: the brake discs are worn too and need changing',
      'aria-label': 'Why the price is higher',
      dataset: { focusKey: 'price-reason' },
      disabled: ui.busy,
      oninput: (e) => {
        ui.priceReason = e.target.value;
      },
    }, ui.priceReason),
  );
}

function lineRow(line, i) {
  const n = i + 1;
  return h(
    'li',
    { class: 'line' },
    h('input', {
      class: 'input',
      type: 'text',
      maxlength: '40',
      placeholder: 'What is it?',
      'aria-label': `Line ${n}: what it is`,
      enterkeyhint: 'next',
      value: line.label,
      dataset: { focusKey: `l${i}-label` },
      disabled: ui.busy,
      oninput: (e) => {
        ui.lines[i].label = e.target.value;
      },
      onkeydown: (e) => enterMoves(e, i, 'label'),
    }),
    h(
      'span',
      { class: 'amount' },
      h('span', { class: 'rupee', 'aria-hidden': 'true', text: '₹' }),
      h('input', {
        class: 'input num',
        type: 'text',
        inputmode: 'numeric',
        pattern: '[0-9]*',
        maxlength: '6',
        placeholder: '0',
        'aria-label': `Line ${n}: price in rupees`,
        enterkeyhint: 'done',
        value: line.amount,
        dataset: { focusKey: `l${i}-amount` },
        disabled: ui.busy,
        oninput: (e) => {
          const clean = e.target.value.replace(/\D/g, '').slice(0, 6);
          if (clean !== e.target.value) e.target.value = clean;
          ui.lines[i].amount = clean;
          updateTotal();
        },
        onkeydown: (e) => enterMoves(e, i, 'amount'),
      }),
    ),
    h(
      'button',
      {
        class: 'remove',
        type: 'button',
        'aria-label': `Remove line ${n}`,
        disabled: ui.lines.length <= 1 || ui.busy,
        onclick: () => {
          ui.lines.splice(i, 1);
          ui.error = '';
          renderJob(true);
          focusLine(Math.min(i, ui.lines.length - 1), 'label');
        },
      },
      '×',
    ),
  );
}

/** Enter (the keyboard's Next / Done) goes to the next box: only the big button sends the price. */
function enterMoves(event, i, field) {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  if (field === 'label') return focusLine(i, 'amount');
  if (i + 1 < ui.lines.length) return focusLine(i + 1, 'label');
  event.target.blur();
}

function addLine() {
  if (ui.lines.length >= MAX_LINES) return;
  ui.lines.push({ label: '', amount: '' });
  ui.error = '';
  renderJob(true);
  focusLine(ui.lines.length - 1, 'label');
}

function updateTotal() {
  const total = linesTotal();
  const out = $('price-total');
  if (out) out.textContent = rupees(total);
  const job = state.jobs && state.jobs.find((j) => j.id === ui.jobId);
  const reason = $('price-reason');
  if (reason && job) reason.hidden = !needsReason(job, total);
  const send = $('send-price');
  if (send && !ui.busy) send.textContent = sendLabel(total);
}

function focusLine(i, field) {
  const el = document.querySelector(`[data-focus-key="l${i}-${field}"]`);
  if (el) el.focus();
}

function sendPrice(job) {
  if (ui.busy) return;
  const items = [];
  for (const [i, line] of ui.lines.entries()) {
    const label = line.label.replace(/\s+/g, ' ').trim();
    const typed = String(line.amount).trim();
    if (!label && !typed) continue;
    if (!label) return priceError(`Line ${i + 1}: say what the ${rupees(amountOf(line))} is for.`, i, 'label');
    if (!typed) return priceError(`Enter the price for "${label}".`, i, 'amount');
    const amount = amountOf(line);
    if (amount > MAX_AMOUNT) return priceError(`"${label}" is over ${rupees(MAX_AMOUNT)}. Check the price.`, i, 'amount');
    items.push({ label, amount });
  }
  if (!items.length) return priceError('Add at least one line with a price.', 0, 'label');
  const total = items.reduce((sum, i) => sum + i.amount, 0);
  const reason = ui.priceReason.replace(/\s+/g, ' ').trim();
  if (needsReason(job, total) && !reason) {
    setUi({ error: `Over ${rupees(job.priceReasonAbove)}: say why it is higher before you send it.`, needReason: true });
    const el = document.querySelector('[data-focus-key="price-reason"]');
    if (el) el.focus();
    return;
  }
  send(job, 'final-quote', reason ? { items, reason } : { items });
}

function priceError(message, i, field) {
  setUi({ error: message });
  focusLine(i, field);
}

/* ---------- sending a step ---------- */

const DONE_TEXT = {
  on_the_way: (who) => `${cap(who)} can see you're on the way.`,
  arrived: (who) => `${cap(who)} can see you've arrived. Check the car, then send the price.`,
  done: (who, job) => (job.status === 'declined' ? 'Job closed.' : 'Job marked done.'),
  'final-quote': (who) => `Price sent. Waiting for ${who} to approve.`,
  accept: () => 'Accepted. It’s on your list.',
  decline: () => 'Sent back to the desk. They’ll give it to someone else.',
  'not-here': (who) => `Marked as missed. ${cap(who)} can pick a new time in the app.`,
};

function move(job, status) {
  send(job, 'status', { status });
}

// "I can't make it": the job goes back to the desk (POST .../accept {accept: false, reason}).
const cantMake = (busy) => h('button', { class: 'btn btn-quiet', type: 'button', disabled: busy, onclick: () => setUi({ confirming: 'release', error: '' }) }, 'I can’t make it');

async function send(job, what, body) {
  if (ui.busy || !state.me) return;
  setUi({ busy: true, error: '' });
  const jobId = job.id;
  const who = job.customer?.name || 'the customer';
  try {
    const data = await api(`/api/mechanic/${enc(state.me.id)}/jobs/${enc(jobId)}/${what}`, { method: 'POST', body });
    discardBefore = fetchSeq + 1; // anything already on its way back is older than this change
    applyJob(data.job);
    if (ui.jobId === jobId) ui = { ...freshUi(jobId), talkOpen: ui.talkOpen };
    toast(DONE_TEXT[what === 'status' ? body.status : what === 'accept' ? (body.accept ? 'accept' : 'decline') : what](who, job));
    if (state.screen === 'job' && ui.jobId === jobId) window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    if (handleAuth(err)) return;
    if (ui.jobId === jobId) Object.assign(ui, { busy: false, error: err.message }, err.code === 'reason_needed' ? { needReason: true } : {});
    refreshJobs(); // the job may have moved on (the customer cancelled, approved…)
  } finally {
    if (ui.jobId === jobId) ui.busy = false;
  }
  if (state.screen === 'job') renderJob(true);
  refreshJobs();
}

/* ---------- small things ---------- */

function setError(el, message) {
  el.textContent = message || '';
  el.hidden = !message;
}

function captureFocus() {
  const a = document.activeElement;
  if (!a || !a.dataset || !a.dataset.focusKey) return null;
  return { key: a.dataset.focusKey, start: a.selectionStart, end: a.selectionEnd };
}

function restoreFocus(saved) {
  if (!saved) return;
  const el = document.querySelector(`[data-focus-key="${saved.key}"]`);
  if (!el) return;
  el.focus({ preventScroll: true });
  try {
    el.setSelectionRange(saved.start, saved.end);
  } catch {
    /* not a text field */
  }
}

let toastTimer = null;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  el.classList.remove('show');
  void el.offsetWidth; // restart the slide-in
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 6000);
}
$('toast').addEventListener('click', () => {
  $('toast').hidden = true;
});

/* ---------- start ---------- */

async function boot() {
  show('boot');
  $('boot-text').textContent = 'Loading…';
  $('boot-retry').hidden = true;
  try {
    state.config = await api('/api/config');
  } catch (err) {
    $('boot-text').textContent = err.offline ? "Can't reach CarFix. Check your internet." : err.message;
    $('boot-retry').hidden = false;
    return;
  }
  const brand = state.config.brand || 'CarFix';
  $('brand').textContent = brand;
  document.title = `${brand} Mechanic`;
  if (state.me) staffResume(() => signOut('Your sign-in has ended. Sign in again.'));
  route();
  if (state.me) refreshJobs();
}

$('boot-retry').addEventListener('click', boot);
boot();
