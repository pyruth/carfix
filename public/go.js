/*
  CarFix on demand: the customer's page (W4, docs/ondemand/PLAN.md).

  A QR sticker in the car opens /go/<code>. One page stays open from the scan
  to the end of the job:

    welcome    the car from the QR code, then "Share location" (one tap), or a typed address
    call       the phone-style call (same look as the customer app): captions, mute, type, end.
               The assistant reads the options out; cards show only when the job's
               pick.onScreen is true (contract section 3, "The screen as a backup").
    job        after the call: pick or pay (when the call dropped), then finding your
               mechanic (the waves), on the way (name, rating, minutes and clock time,
               no map), the worry cards (late, no one free, mechanic cancelled),
               arrived, working, done, cancelled or refunded (contract section 9).
    ring       "CarFix is calling": full screen when job.rings has one ringing.
    pay sheet  the demo UPI sheet: Success or Fail.

  Live: GET /api/od/jobs/:id/stream (job.updated carries the whole job), plus a
  refetch every 10 s. The job is remembered per QR code in localStorage, so
  opening /go/<code> again shows the latest news.

  For building and demos:
    ?fixture=<name>   a sample job from contracts/fixtures/ondemand (no commands are sent;
                      taps are simulated on the page). &cards=1 puts the option cards on screen.
    ?at=<lat>,<lng>   the location, without asking
  POST /api/od/dev/replay {jobId} plays fixtures on the open page's job.

  Everything the server or the caller sent goes in with textContent.
*/

import { el, icon, inr } from '/ui.js';

const $ = (id) => document.getElementById(id);
const app = $('app');
const params = new URLSearchParams(location.search);
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const code = ((location.pathname.match(/^\/go\/([A-Za-z0-9-]{1,32})$/) || [])[1] || '').toUpperCase();
const LANGS = { en: 'English', hi: 'Hindi', ta: 'Tamil' };
const SERVICE = { wash: 'Car wash', breakdown: 'Breakdown help', battery: 'New battery' };
const AFTER_PAY = ['paid', 'dispatching', 'no_partner', 'assigned', 'en_route', 'arrived', 'started', 'completed', 'partner_cancelled'];
const ON_JOB = ['assigned', 'en_route', 'arrived', 'started'];
const ENDED = ['completed', 'cancelled', 'refunded'];
const RING_MS = 40_000; // the server marks a ring missed after 30 s; this is a backstop if that news is lost

const S = {
  fixture: params.get('fixture'),
  at: parseAt(params.get('at')),
  lang: readSaved('carfix-lang') || 'en',
  q: null, // the QR lookup: { car, customer }
  services: null, // services.json, for the "from ₹…" prices on the welcome screen
  loc: null, // { lat, lng, accuracyM } or { address, landmark }, via 'web'
  job: null,
  jobId: null,
  call: null, // the live call, see startCall
  sample: false, // a fixture shown as a call (no real call)
  stream: null,
  followId: null,
  poll: null,
  handledRings: new Set(),
  ring: null, // { id, timer }
  askedOptions: new Set(), // "jobId:reason": show-options already sent
  noMic: false,
  addrOpen: false, // the typed-address form is open
  pay: null, // { busy, failed, fails, done }
  versions: {}, // jobId -> the newest version the server sent (a sample fixture's own version doesn't count)
  partnerName: {}, // jobId -> the last partner's first name (cleared from the job at the next dispatch)
  noticeTimer: null,
};
if (!LANGS[S.lang]) S.lang = 'en';

/* ---------- small helpers ---------- */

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

const jobKey = () => `carfix-od-job:${code || '-'}`;

function rememberJob(job) {
  if (S.fixture || !job) return;
  save(jobKey(), JSON.stringify({ jobId: job.id, at: Date.now() }));
}

function savedJobId() {
  try {
    const v = JSON.parse(readSaved(jobKey()) || 'null');
    return v && typeof v.jobId === 'string' ? v.jobId : null;
  } catch {
    return null;
  }
}

function forgetJob() {
  save(jobKey(), null);
}

function parseAt(v) {
  const m = String(v || '').match(/^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

function opId() {
  try {
    if (crypto.randomUUID) return `go-${crypto.randomUUID()}`;
  } catch {
    /* not a secure page */
  }
  return `go-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** ₹4,400 from paise; a credit shows as −₹1,000. */
function money(paise) {
  const n = Math.round(Number(paise) || 0) / 100;
  const text = inr(Math.abs(Number.isInteger(n) ? n : Number(n.toFixed(2))));
  return n < 0 ? `−${text}` : text;
}

/** 4:35 pm, in Bengaluru time. */
function clock(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  try {
    return new Date(t).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }).toLowerCase();
  } catch {
    return new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).toLowerCase();
  }
}

function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function fillIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((node) => {
    if (!node.firstChild || node.firstChild.nodeType !== 1 || node.firstChild.tagName.toLowerCase() !== 'svg') {
      node.prepend(icon(node.dataset.icon, Number(node.dataset.size) || 22));
    }
  });
}

function notice(text, ms = 6000) {
  const n = $('notice');
  clearTimeout(S.noticeTimer);
  n.textContent = text || '';
  n.hidden = !text;
  if (text && ms) S.noticeTimer = setTimeout(() => (n.hidden = true), ms);
}

function show(name) {
  if (app.dataset.screen === name) return;
  app.dataset.screen = name;
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('on', s.dataset.name === name));
  const on = document.querySelector('.screen.on .scroll');
  if (on) on.scrollTop = 0;
}

/* ---------- the server ---------- */

/** Always resolves: { ok: true, ...body } or { ok: false, status, error, ...body }. */
async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch {
    return { ok: false, status: 0, error: 'offline' };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) return { ...data, ok: false, status: res.status, error: data.error || `http_${res.status}` };
  return { ...data, ok: true, status: res.status };
}

/** A failed command in words. */
function problem(r, what = 'That') {
  if (r.error === 'not_built') return `${what} isn't connected yet in this build (workstream ${r.workstream || '?'}). It works once that part is merged.`;
  if (r.error === 'offline') return "We couldn't reach CarFix. Check your internet, then try again.";
  if (r.error === 'stale_version') return 'Your booking just changed. Showing the latest.';
  if (r.error === 'not_allowed') return r.reason === 'out_of_area' ? "We're only in Bengaluru for now." : "That can't be done at this step. Call CarFix and we'll help.";
  if (r.status === 429) return 'Too many tries. Wait a few seconds, then try again.';
  return typeof r.error === 'string' && r.error.includes(' ') ? r.error : r.message || 'Something went wrong. Try again, or call CarFix.';
}

const command = (path, body) => api(`/api/od/jobs/${encodeURIComponent(S.jobId)}${path}`, { method: 'POST', body: { opId: opId(), ...body } });

/**
 * A new job from the server ('server': a command or a load), the stream, a
 * refetch ('poll') or a tap simulated on a sample job ('sample').
 * Events can arrive out of order: a version lower than the newest the server
 * has sent for this job is ignored (a refetch must be newer still).
 */
function setJob(job, source = 'server') {
  if (!job || typeof job !== 'object') return;
  const prev = S.job && S.job.id === job.id ? S.job : null;
  if (source !== 'sample') {
    const v = Number(job.version) || 0;
    const seen = S.versions[job.id];
    if (seen != null && (v < seen || (source === 'poll' && v <= seen))) return;
    S.versions[job.id] = v;
  }
  S.job = job;
  S.jobId = job.id;
  if (job.partner && job.partner.firstName) S.partnerName[job.id] = job.partner.firstName;
  rememberJob(job);
  render(prev);
}

async function refetch() {
  if (!S.jobId || S.fixture || S.jobId.startsWith('fx-')) return;
  const r = await api(`/api/od/jobs/${encodeURIComponent(S.jobId)}`);
  if (r.ok && r.job) setJob(r.job, 'poll');
}

/** The live stream for this job, and the 10 s refetch behind it. */
function follow(jobId) {
  if (!jobId || S.followId === jobId) return;
  if (S.stream) S.stream.close();
  clearInterval(S.poll);
  S.followId = jobId;
  if ('EventSource' in window) {
    let opened = false;
    const es = new EventSource(`/api/od/jobs/${encodeURIComponent(jobId)}/stream`);
    es.addEventListener('job.updated', (e) => {
      try {
        const ev = JSON.parse(e.data);
        const job = ev && ev.data && ev.data.job;
        if (job && job.id === S.jobId) setJob(job, 'stream');
      } catch {
        /* a broken event: the refetch catches up */
      }
    });
    // After a reconnect, catch up on anything missed while it was down.
    es.onopen = () => {
      if (opened) refetch();
      opened = true;
    };
    S.stream = es;
  }
  S.poll = setInterval(() => {
    if (!document.hidden) refetch();
  }, 10_000);
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refetch();
});

/* ---------- reading the job ---------- */

const chosenOf = (job) => (job && job.chosenOptionId ? (job.options || []).find((o) => o.id === job.chosenOptionId) || null : null);
const activeFlag = (job, reason) => (job.flags || []).some((f) => f.reason === reason && !f.resolvedAt);
const partnerName = (job) => (job.partner && job.partner.firstName) || S.partnerName[job.id] || null;
const paidPaise = (job) => (job.payment && job.payment.amountPaise) || (chosenOf(job) ? chosenOf(job).payNowPaise : 0) || 0;
const wasPaid = (job) => job.payment && ['paid', 'refunded'].includes(job.payment.status) && paidPaise(job) > 0;

/** { min, at } for "About 12 min, by 4:35 pm". */
function eta(job) {
  const p = job.partner;
  if (!p) return null;
  const at = Date.parse(p.etaAt);
  // Live minutes from the clock time while it's ahead; the server's minutes otherwise.
  const min = Number.isFinite(at) && at > Date.now() ? Math.max(1, Math.ceil((at - Date.now()) / 60000)) : Math.max(1, Math.round(Number(p.etaMin) || 1));
  return { min, at: clock(p.etaAt) };
}
const etaText = (job, { lower = false } = {}) => {
  const e = eta(job);
  if (!e) return '';
  return `${lower ? 'about' : 'About'} ${e.min} min${e.at ? `, by ${e.at}` : ''}`;
};

/** The waves of the current round: everything from the last wave 1 on. */
function currentWaves(job) {
  const waves = (job.dispatch && job.dispatch.waves) || [];
  let start = 0;
  waves.forEach((w, i) => {
    if (Number(w.n) === 1) start = i;
  });
  return waves.slice(start);
}

function waveLines(job) {
  const waves = currentWaves(job);
  if (!waves.length) return [{ text: 'Looking for the nearest mechanic…', now: true }];
  return waves.map((w, i) => {
    const last = i === waves.length - 1;
    const asked = Number(w.asked) || 0;
    const live = last && !w.endedAt && job.state === 'dispatching';
    if (live) return { text: asked ? `Asking ${asked} ${asked === 1 ? 'mechanic' : 'mechanics'} within ${w.radiusKm} km…` : `Looking within ${w.radiusKm} km…`, now: true };
    if (!asked) return { text: `No one free within ${w.radiusKm} km.`, none: true };
    return { text: `Asked ${asked} ${asked === 1 ? 'mechanic' : 'mechanics'} within ${w.radiusKm} km.` };
  });
}

/** The worry moment the job is in, with the words from contract section 9, or null. */
function worry(job) {
  const who = partnerName(job);
  if (job.state === 'no_partner') return { reason: 'no_partner', title: 'No mechanic is free near you right now.', text: "We're still on it." };
  if (job.state === 'partner_cancelled' || (job.state === 'dispatching' && activeFlag(job, 'partner_cancelled'))) {
    return { reason: 'partner_cancelled', title: `${who || 'Your mechanic'} had to cancel.`, text: "We're finding someone else for you now." };
  }
  if (['assigned', 'en_route'].includes(job.state) && activeFlag(job, 'late')) {
    return { reason: 'late', title: `${who || 'Your mechanic'} is running late.`, text: `New time: ${etaText(job, { lower: true })}. Sorry about this.` };
  }
  return null;
}

/** The last ring about this reason that the customer didn't take. */
function missedRing(job, reason) {
  const rings = (job.rings || []).filter((r) => (r.reasons || []).includes(reason));
  const last = rings[rings.length - 1];
  return last && (['declined', 'missed'].includes(last.state) || (S.handledRings.has(last.id) && last.state === 'ringing')) ? last : null;
}

/* ---------- drawing ---------- */

function render(prev) {
  const job = S.job;
  if (!job) return;
  // A sample call screen (a fixture) ends when the job moves past the call (a replay).
  if (S.sample && !['draft', 'quoted'].includes(job.state)) {
    S.sample = false;
    setPhase('idle');
  }
  updateRing(job);
  if (S.pay) drawPay();
  if (S.call || S.sample) return renderCall(job, prev);
  renderJob(job);
}

/** The screen for the job when no call is open. */
function renderJob(job) {
  const body = $('jobBody');
  const bottom = $('jobBottom');
  $('jobRef').textContent = job.ref || '';
  const parts = [];
  const actions = [];
  const callBtn = (label = 'Call CarFix', cls = 'btn primary') => el('button', { type: 'button', class: cls, onclick: () => startCall(AFTER_PAY.includes(job.state) ? 'status' : 'booking') }, icon('phone', 20), label);
  const statusFoot = () => el('p', { class: 'fine center', text: 'Need to change or cancel? Call CarFix.' });

  if (job.state === 'draft' && (activeFlag(job, 'safety') || activeFlag(job, 'handover'))) {
    parts.push(
      el('span', { class: 'icon-tile amber' }, icon('users', 28)),
      el('h1', { class: 'title', text: 'Our team has your details' }),
      el('p', { class: 'lede', text: "You told us you're not somewhere safe, so a person from CarFix is taking this over." }),
      el('div', { class: 'step-card' }, el('b', { text: 'Stay safe' }), el('p', { text: 'If you can, move away from traffic and switch on your hazard lights. In an emergency, call 112.' })),
    );
    actions.push(callBtn('Call CarFix'));
  } else if (job.state === 'draft') {
    parts.push(
      el('span', { class: 'icon-tile' }, icon('phone', 28)),
      el('h1', { class: 'title', text: "Let's finish your booking" }),
      el('p', { class: 'lede', text: 'The call ended before we had everything. Call CarFix to carry on. It takes about a minute.' }),
    );
    actions.push(callBtn());
  } else if (job.state === 'quoted') {
    const chosen = chosenOf(job);
    parts.push(
      el('p', { class: 'kicker', text: SERVICE[job.service] || 'Your booking' }),
      el('h1', { class: 'title', text: chosen ? 'Ready to pay' : 'Pick one' }),
      el('p', { class: 'lede', text: chosen ? 'Tap Pay when you’re ready. Tap another option to change it.' : 'Tap an option, or call CarFix and say which one.' }),
      optionCards(job),
    );
    if (chosen) actions.push(el('button', { type: 'button', class: 'btn primary', onclick: openPay }, `Pay ${money(chosen.payNowPaise)}`));
    actions.push(callBtn(chosen ? 'Call CarFix' : 'Call CarFix instead', chosen ? 'btn outline' : 'btn primary'));
  } else if (job.state === 'cancelled' || job.state === 'refunded') {
    const paid = wasPaid(job);
    parts.push(
      el('span', { class: 'icon-tile' }, icon('x', 28)),
      el('h1', { class: 'title', text: 'Cancelled.' }),
      el('p', { class: 'lede', text: paid ? `${money(paidPaise(job))} is on its way back to you.` : 'Nothing was charged.' }),
      bookingFacts(job),
    );
    if (paid) actions.push(callBtn('Call CarFix', 'btn outline'));
    actions.push(el('button', { type: 'button', class: 'btn primary', onclick: newBooking }, 'Start a new booking'));
  } else if (job.state === 'completed') {
    const chosen = chosenOf(job);
    const rest = chosen ? (Number(chosen.totalPaise) || 0) - (Number(chosen.payNowPaise) || 0) : 0;
    const who = partnerName(job);
    parts.push(
      el('span', { class: 'check-badge' }, icon('check', 30)),
      el('h1', { class: 'title', text: `Done. You paid ${money(paidPaise(job))}.` }),
      job.service === 'breakdown' && rest > 0 ? el('p', { class: 'lede strong', text: `Pay ${who || 'the mechanic'} the rest on the spot: ${money(rest)}.` }) : null,
      job.service === 'breakdown' && rest <= 0 && chosen && chosen.id === 'bd-check' ? el('p', { class: 'lede', text: 'Any repair price was agreed with you on the spot.' }) : null,
      progress(job),
      bookingFacts(job),
    );
    actions.push(callBtn('Call CarFix', 'btn outline'), statusFoot());
  } else {
    // paid, dispatching, no_partner, assigned, en_route, arrived, started, partner_cancelled
    parts.push(...tracking(job));
    const w = worry(job);
    if (!w) actions.push(callBtn());
    actions.push(statusFoot());
  }

  body.replaceChildren(...parts.filter(Boolean));
  bottom.replaceChildren(...actions.filter(Boolean));
  show('job');
}

/** After paying: the news, the waves or the mechanic, the steps and the booking. */
function tracking(job) {
  const who = partnerName(job) || 'Your mechanic';
  const w = worry(job);
  const out = [el('p', { class: 'kicker', text: SERVICE[job.service] || 'Your booking' })];
  if (w) {
    const missed = missedRing(job, w.reason);
    out.push(
      el(
        'div',
        { class: 'worry', role: 'status' },
        el('b', { text: w.title }),
        el('p', { text: w.text }),
        missed ? el('p', { class: 'worry-missed', text: `We tried to call you at ${clock(missed.endedAt || missed.at)}.` }) : null,
        el('button', { type: 'button', class: 'btn primary', onclick: () => startCall('status') }, icon('phone', 20), 'Call CarFix'),
      ),
    );
  } else if (job.state === 'paid' || job.state === 'dispatching') {
    out.push(el('h1', { class: 'title', text: 'Booked. Finding your mechanic.' }));
  } else if (job.state === 'assigned' || job.state === 'en_route') {
    out.push(el('h1', { class: 'title', text: `${who} is coming.` }), el('p', { class: 'lede eta', text: `${etaText(job)}.` }));
  } else if (job.state === 'arrived') {
    out.push(el('h1', { class: 'title', text: `${who} has arrived.` }));
  } else if (job.state === 'started') {
    out.push(el('h1', { class: 'title', text: `${who} is working on your car.` }));
  }

  if (['paid', 'dispatching', 'no_partner'].includes(job.state)) out.push(wavesCard(job));
  if (ON_JOB.includes(job.state) && job.partner) out.push(mechanicCard(job));
  out.push(progress(job), bookingFacts(job));
  return out;
}

function wavesCard(job) {
  const lines = job.state === 'no_partner' ? waveLines(job).map((l) => ({ ...l, now: false })) : waveLines(job);
  return el(
    'div',
    { class: 'card pad waves' },
    el('p', { class: 'label', text: job.state === 'no_partner' ? 'Who we asked' : 'Finding your mechanic' }),
    el('ul', {}, ...lines.map((l) => el('li', { class: l.now ? 'now' : l.none ? 'none' : '' }, el('i', { 'aria-hidden': 'true' }), el('span', { text: l.text })))),
    el('p', { class: 'fine', text: 'The nearest free mechanic takes it.' }),
  );
}

function mechanicCard(job) {
  const p = job.partner;
  const rating = Number(p.rating);
  const km = Number(p.km);
  const sub = job.state === 'arrived' || job.state === 'started' ? 'At your car' : Number.isFinite(km) && km > 0 ? `${km < 1 ? km.toFixed(1) : Math.round(km)} km away` : 'On the way';
  return el(
    'div',
    { class: 'card mech' },
    el('span', { class: 'avatar', 'aria-hidden': 'true', text: (p.firstName || '?').charAt(0).toUpperCase() }),
    el(
      'span',
      { class: 'mech-text' },
      el('b', {}, p.firstName || 'Your mechanic', Number.isFinite(rating) && rating > 0 ? el('span', { class: 'stars', 'aria-label': `rated ${rating} out of 5`, text: `★ ${rating.toFixed(1)}` }) : null),
      el('span', { text: sub }),
    ),
  );
}

const STEPS = [
  ['Booked', 'paid'],
  ['Mechanic found', 'assigned'],
  ['On the way', 'en_route'],
  ['Arrived', 'arrived'],
  ['Working on your car', 'started'],
  ['Done', 'completed'],
];
const STEP_OF = { paid: 0, dispatching: 0, no_partner: 0, partner_cancelled: 0, assigned: 1, en_route: 2, arrived: 3, started: 4, completed: 5 };

/** The steps: the ones reached are ticked; the next one is what we're waiting for. */
function progress(job) {
  const at = STEP_OF[job.state] ?? 0;
  const timeOf = (state) => {
    const t = [...(job.timeline || [])].reverse().find((e) => e.state === state);
    return t ? clock(t.at) : '';
  };
  return el(
    'ol',
    { class: 'timeline', 'aria-label': 'Progress' },
    ...STEPS.map(([label, state], i) => {
      const cls = i <= at ? 'done' : i === at + 1 ? 'now' : 'todo';
      return el(
        'li',
        { class: cls },
        el('span', { class: 'tl-dot' }, cls === 'done' ? icon('check', 12) : null),
        el('span', { class: 'tl-text' }, el('b', { text: label })),
        el('span', { class: 'tl-time', text: i <= at ? timeOf(state) : '' }),
      );
    }),
  );
}

function bookingFacts(job) {
  const chosen = chosenOf(job);
  const rows = [];
  if (chosen) rows.push(['Booked', chosen.title]);
  if (job.payment && job.payment.status === 'paid') rows.push([job.service === 'breakdown' ? 'Paid now' : 'Paid', `${money(paidPaise(job))}${job.service === 'breakdown' ? ' visit fee' : ''}`]);
  if (chosen && job.service === 'breakdown' && !ENDED.includes(job.state)) {
    const rest = (Number(chosen.totalPaise) || 0) - (Number(chosen.payNowPaise) || 0);
    if (rest > 0) rows.push(['On the spot', `${money(rest)} to the mechanic`]);
    else if (chosen.id === 'bd-check') rows.push(['On the spot', 'Agreed with you before any work']);
  }
  const car = job.car && job.car.name ? `${job.car.name}${job.car.year ? `, ${job.car.year}` : ''}` : '';
  if (car) rows.push(['Car', car]);
  const loc = job.location || {};
  const where = [loc.address, loc.landmark].filter(Boolean).join(' · ') || (Number.isFinite(loc.lat) ? 'Your shared location' : '');
  if (where) rows.push(['Where', where]);
  if (!rows.length) return null;
  return el('div', { class: 'card facts-card' }, ...rows.map(([k, v]) => el('div', { class: 'fact' }, el('span', { text: k }), el('b', { text: v }))));
}

/* ---------- the options, as cards (only as a backup to voice) ---------- */

function optionCards(job, { inCall = false } = {}) {
  const options = job.options || [];
  const battery = job.service === 'battery';
  const wrap = el('div', { class: 'pick', role: 'group', 'aria-label': 'Options' });
  if (inCall) wrap.append(el('p', { class: 'label', text: 'Tap one, or just say it' }));
  options.forEach((o) => {
    const picked = job.chosenOptionId === o.id;
    const main = battery && o.brand ? o.brand : o.title;
    const spec = battery ? String(o.title || '').replace(/,.*$/, '').replace(o.brand || '', '').trim() : '';
    const sub = battery
      ? [spec, o.warrantyYears ? `${o.warrantyYears}-year warranty` : null].filter(Boolean).join(' · ')
      : job.service === 'breakdown' && o.payNowPaise < o.totalPaise
        ? `${money(o.payNowPaise)} visit fee now, ${money(o.totalPaise - o.payNowPaise)} when it's done`
        : job.service === 'breakdown' && o.id === 'bd-check'
          ? 'Visit fee now; the repair price is agreed on the spot'
          : o.note || '';
    wrap.append(
      el(
        'button',
        { type: 'button', class: 'opt-card', 'aria-pressed': String(picked), disabled: S.pay && S.pay.busy ? true : null, onclick: () => choose(o.id) },
        el('span', { class: 'opt-main' }, el('b', { text: main }), sub ? el('small', { text: sub }) : null),
        el('span', { class: 'opt-price' }, el('b', { text: money(o.totalPaise) }), picked ? el('small', { class: 'opt-picked' }, icon('check', 14), 'Picked') : null),
      ),
    );
  });
  if (battery) {
    const note = (options.find((o) => o.note) || {}).note;
    const credit = options.some((o) => (o.lines || []).some((l) => l.pricePaise < 0));
    wrap.append(el('p', { class: 'fine', text: [note ? `${note}.` : null, credit ? 'Prices are after the old-battery credit.' : null, 'Sample prices.'].filter(Boolean).join(' ') }));
  }
  return wrap;
}

async function choose(optionId) {
  const job = S.job;
  if (!job || job.state !== 'quoted') return;
  if (S.fixture) {
    setJob({ ...job, chosenOptionId: optionId, pick: { ...job.pick, via: 'screen' } }, 'sample');
    return openPay();
  }
  const r = await command('/choose', { optionId, via: 'screen' });
  if (r.ok && r.job) setJob(r.job);
  if (!r.ok) {
    if (r.error === 'stale_version') refetch();
    return notice(problem(r, 'Picking on screen'));
  }
  openPay();
}

/** The screen backup the page asks for itself: the call dropped, or there's no microphone. */
async function showOptionsFor(reason) {
  const job = S.job;
  if (!job || S.fixture || job.state !== 'quoted' || job.chosenOptionId || (job.pick && job.pick.onScreen)) return;
  const key = `${job.id}:${reason}`;
  if (S.askedOptions.has(key)) return;
  S.askedOptions.add(key);
  const r = await command('/show-options', { reason });
  if (r.ok && r.job) setJob(r.job);
}

/* ---------- the demo UPI sheet ---------- */

function openPay() {
  const chosen = chosenOf(S.job);
  if (!chosen || S.job.state !== 'quoted') return;
  S.pay = S.pay && !S.pay.done ? S.pay : { busy: false, failed: false, fails: 0, done: false };
  drawPay();
}

function closePay() {
  S.pay = null;
  $('sheet').hidden = true;
  $('sheet').replaceChildren();
}

function drawPay() {
  const job = S.job;
  const chosen = chosenOf(job);
  if (!S.pay) return;
  if (!chosen || !job || job.state !== 'quoted') {
    // Paid (here, or from another tab), or the job moved on: the sheet has done its work.
    return closePay();
  }
  const p = S.pay;
  const rest = (Number(chosen.totalPaise) || 0) - (Number(chosen.payNowPaise) || 0);
  const sheet = el(
    'div',
    { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'payTitle' },
    el(
      'div',
      { class: 'sheet-head' },
      el('div', {}, el('h2', { id: 'payTitle', text: p.failed ? 'Try again?' : 'Pay with UPI' }), el('p', { text: 'Demo payment: no money moves.' })),
      el('button', { type: 'button', class: 'close-btn', 'aria-label': 'Close', onclick: closePay }, icon('x', 20)),
    ),
    el(
      'div',
      { class: 'card pay-card' },
      el('span', { class: 'pay-to', text: 'To CarFix' }),
      el('b', { class: 'pay-amount', text: money(chosen.payNowPaise) }),
      el('span', { class: 'pay-what', text: chosen.title }),
      job.service === 'breakdown' && rest > 0 ? el('span', { class: 'pay-rest', text: `Visit fee now. ${money(rest)} more to the mechanic when the job is done.` }) : null,
      job.service === 'battery' ? el('span', { class: 'pay-rest', text: 'Fitting included. Sample prices.' }) : null,
    ),
    p.failed
      ? el(
          'div',
          { class: 'note amber', role: 'alert' },
          el('b', { text: "The payment didn't go through. " }),
          'Nothing was taken.',
          p.fails >= 2 ? el('span', { class: 'block', text: ' Want help? Call CarFix and we’ll connect you to a person.' }) : null,
        )
      : null,
    el(
      'div',
      { class: 'pay-actions' },
      el('button', { type: 'button', class: 'btn primary', disabled: p.busy || null, onclick: () => pay('success') }, p.busy === 'success' ? 'Paying…' : p.failed ? `Try again · ${money(chosen.payNowPaise)}` : `Success (demo) · ${money(chosen.payNowPaise)}`),
      el('button', { type: 'button', class: 'btn outline', disabled: p.busy || null, onclick: () => pay('fail') }, 'Fail (demo)'),
    ),
  );
  const wrap = $('sheet');
  wrap.replaceChildren(sheet);
  wrap.hidden = false;
}

async function pay(result) {
  const p = S.pay;
  if (!p || p.busy) return;
  p.busy = result;
  drawPay();
  if (S.fixture) {
    // A sample: show what the customer would see, without the server.
    await new Promise((r) => setTimeout(r, 400));
    p.busy = false;
    if (result === 'fail') {
      p.failed = true;
      p.fails += 1;
      return drawPay();
    }
    const job = S.job;
    closePay();
    S.sample = false; // paid: on to "Finding your mechanic"
    setPhase('idle');
    return setJob({ ...job, state: 'paid', payment: { ...job.payment, status: 'paid', amountPaise: chosenOf(job).payNowPaise, ref: 'DEMO-UPI-SAMPLE' } }, 'sample');
  }
  const r = await command('/pay', { result });
  p.busy = false;
  const job = r.job;
  if (job) setJob(job);
  if (S.pay !== p) return; // the sheet closed itself: paid
  if (r.ok && job && job.payment && job.payment.status === 'paid') return closePay();
  if (result === 'fail' || (job && job.payment && job.payment.status === 'failed') || r.error === 'payment_failed') {
    p.failed = true;
    p.fails += 1;
    return drawPay();
  }
  drawPay();
  if (!r.ok) notice(problem(r, 'Payment'));
}

/* ---------- welcome ---------- */

function renderWelcome() {
  const car = S.q && S.q.car;
  $('carLine').hidden = false;
  $('carText').textContent = car
    ? `Your ${car.name}${car.year ? `, ${car.year}` : ''}`
    : code
      ? "We couldn't read this sticker. The call will ask which car."
      : 'The call will ask which car.';
  $('carLine').classList.toggle('muted', !car);
  drawPrices();
  drawLocation();
  show('welcome');
}

/**
 * "from ₹…" beside each service: the lowest price in services.json (the prices the
 * quote uses), for this car when the QR code knows it. Hidden when the list didn't load.
 */
function drawPrices() {
  const sv = S.services && S.services.services;
  if (!sv) return;
  const car = (S.q && S.q.car) || {};
  const seg = car.segment;
  const low = (list) => list.filter((n) => Number.isFinite(n)).reduce((a, b) => Math.min(a, b), Infinity);
  const from = {};
  try {
    from.wash = low(sv.wash.packages.map((p) => (seg && Number.isFinite(p.price[seg]) ? p.price[seg] : low(Object.values(p.price)))));
    from.breakdown = low(sv.breakdown.jobs.map((j) => j.price));
    const b = sv.battery;
    const spec = b.fitment[`${car.carId}|${car.fuel}`] || (seg && b.segmentSpec[seg]);
    const specs = spec && b.specs[spec] ? [b.specs[spec]] : Object.values(b.specs);
    from.battery = low(specs.flatMap((x) => Object.values(x))) - (b.oldBatteryCreditPaise || 0);
  } catch {
    return; // a different services.json: no prices rather than wrong ones
  }
  for (const [name, paise] of Object.entries(from)) {
    const node = document.querySelector(`[data-from="${name}"]`);
    if (!node) continue;
    node.hidden = !(Number.isFinite(paise) && paise > 0);
    if (!node.hidden) node.replaceChildren(el('span', { text: 'from' }), el('b', { text: money(paise) }));
  }
}

function drawLocation() {
  const loc = S.loc;
  const pinned = Boolean(loc && Number.isFinite(loc.lat));
  $('locDone').hidden = !pinned;
  if (pinned) $('locDoneText').textContent = loc.accuracyM ? `Within about ${Math.max(5, Math.round(loc.accuracyM))} m` : 'Your mechanic gets a pin';
  // With the address form open, the main button calls with what's typed (and the pin, if any).
  const calls = pinned || S.addrOpen;
  $('shareLabel').textContent = calls ? 'Call CarFix' : 'Share location';
  $('shareBtn').replaceChildren(icon(calls ? 'phone' : 'locate', 22), $('shareLabel'));
  $('typeAddr').hidden = S.addrOpen && pinned;
  $('typeAddr').textContent = S.addrOpen ? 'Share location instead' : 'Type the address instead';
}

function locate() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('This phone can’t share its location here. Type the address instead.'));
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracyM: Math.round(pos.coords.accuracy || 0) || undefined }),
      (err) =>
        reject(new Error(err && err.code === 1 ? 'Location is blocked for this page. Allow it, or type the address instead.' : 'We couldn’t get your location. Try again, or type the address instead.')),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 },
    );
  });
}

function mainButton(event) {
  if (S.addrOpen) return callWithAddress(event);
  return shareLocation();
}

async function shareLocation() {
  if (Number.isFinite(S.loc && S.loc.lat)) return startCall('booking');
  const btn = $('shareBtn');
  btn.disabled = true;
  $('shareLabel').textContent = 'Getting your location…';
  $('locError').hidden = true;
  try {
    S.loc = { ...(await locate()), via: 'web' };
    drawLocation();
    btn.disabled = false;
    startCall('booking');
  } catch (err) {
    btn.disabled = false;
    drawLocation();
    $('locError').textContent = err.message;
    $('locError').hidden = false;
    openAddress();
  }
}

function openAddress() {
  S.addrOpen = true;
  $('addrForm').hidden = false;
  drawLocation();
  $('addrInput').focus({ preventScroll: false });
}

function toggleAddress() {
  if (!S.addrOpen) return openAddress();
  // "Share location instead"
  S.addrOpen = false;
  $('addrForm').hidden = true;
  drawLocation();
  shareLocation();
}

function callWithAddress(event) {
  if (event) event.preventDefault();
  const address = $('addrInput').value.trim();
  const pinned = Number.isFinite(S.loc && S.loc.lat);
  if (pinned && !address) return startCall('booking');
  if (address.length < 4) {
    $('locError').textContent = 'Type where the car is: a street, an area, or a landmark.';
    $('locError').hidden = false;
    return $('addrInput').focus();
  }
  $('locError').hidden = true;
  // Keep a shared pin if there is one; the address helps the mechanic find the car.
  S.loc = { ...(pinned ? S.loc : {}), address, landmark: $('landmarkInput').value.trim() || undefined, via: 'web' };
  startCall('booking');
}

function newBooking() {
  forgetJob();
  if (S.stream) S.stream.close();
  clearInterval(S.poll);
  S.stream = null;
  S.followId = null;
  S.job = null;
  S.jobId = null;
  closePay();
  stopRing();
  if (S.fixture) {
    location.href = location.pathname;
    return;
  }
  renderWelcome();
}

async function createJob() {
  const body = { opId: opId() };
  if (code) body.qr = code;
  if (S.q && S.q.car) body.car = S.q.car;
  if (S.loc) body.location = S.loc;
  const r = await api('/api/od/jobs', { method: 'POST', body });
  if (r.ok && r.job) {
    setJob(r.job);
    follow(r.job.id);
  }
  return r;
}

/* ---------- the call ---------- */

const SOCKET_PHASE = { listening: 'listening', processing: 'thinking', speaking: 'speaking', holding: 'transfer', with_person: 'connected' };
const TURN = {
  speaking: ['talk', 'CarFix is talking…'],
  listening: ['you', 'Your turn · speak'],
  hearing: ['you', 'Listening…'],
  thinking: ['wait', 'One moment…'],
  connecting: ['wait', 'Calling…'],
  transfer: ['wait', 'Waiting for the team…'],
  connected: ['you', 'With the CarFix team'],
  ended: ['off', 'Call ended'],
  sample: ['off', 'Sample job: no call is running'],
  idle: ['off', ''],
};

const phase = () => app.dataset.phase;

function setPhase(value) {
  app.dataset.phase = value;
  updateTurn();
  updateStatus();
}

function updateTurn() {
  const c = S.call;
  let [kind, text] = TURN[phase()] || TURN.idle;
  if (phase() === 'listening' && c && c.typing) text = 'Your turn · type below';
  if (c && c.muted && ['listening', 'hearing'].includes(phase())) [kind, text] = ['off', "You're muted · tap Mute to talk"];
  $('turn').className = `turn ${kind}`;
  $('turnText').textContent = text;
}

function updateStatus() {
  const c = S.call;
  const t = c ? duration(Date.now() - c.startedAt) : '';
  const text = { connecting: 'Calling…', transfer: `On hold · ${t}`, connected: `With the team · ${t}`, ended: 'Call ended', sample: 'Sample job', idle: '' }[phase()];
  $('callStatus').textContent = text ?? `On call · ${t}`;
}

function setLangChip(lang) {
  if (lang && LANGS[lang]) {
    $('langChip').textContent = LANGS[lang];
    if (lang !== S.lang) {
      S.lang = lang;
      save('carfix-lang', lang); // the next call starts in this language (shared with the customer app)
    }
  } else $('langChip').textContent = 'Any language';
}

function addLine(kind, text, lang) {
  const list = $('captions');
  if (kind === 'assistant') list.querySelectorAll('.assistant:not(.old), .caller:not(.old)').forEach((li) => li.classList.add('old'));
  const li = el('li', { class: kind, lang: lang || null, text });
  const cards = $('callCards');
  // The option cards stay under the newest words.
  if (cards && cards.parentNode === list) list.insertBefore(li, cards);
  else list.append(li);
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

const hideTyping = () => $('typingDots')?.remove();

function openKeyboard(open) {
  $('typeForm').hidden = !open;
  $('keyboardBtn').setAttribute('aria-pressed', String(open));
  if (open) $('typeInput').focus({ preventScroll: true });
}

function setMuted(muted) {
  const c = S.call;
  if (c) {
    c.muted = muted;
    c.voice?.mute(muted);
  }
  $('muteBtn').setAttribute('aria-pressed', String(muted));
  $('muteLabel').textContent = muted ? 'Unmute' : 'Mute';
  updateTurn();
}

function resetCallScreen() {
  $('captions').replaceChildren();
  $('payBar').hidden = true;
  openKeyboard(false);
  setMuted(false);
  setLangChip(null);
}

/**
 * Start a call to CarFix. kind: 'booking' (a draft or quoted job, or none yet),
 * 'status' (after paying) or 'ring' (answering "CarFix is calling", with ringId).
 * Must run inside a tap: browsers allow the microphone and sound only then.
 */
async function startCall(kind, { ringId = null } = {}) {
  if (S.call) return show('call');
  if (S.fixture) {
    notice('This is a sample job, so no call starts. Open /go/CF-DEMO1 for a real call.');
    return;
  }
  if (!window.CarfixVoice || typeof window.CarfixVoice.connect !== 'function' || !('WebSocket' in window)) {
    return notice('This browser can’t make the call. Open the page in Chrome or Safari.');
  }
  closePay();
  stopRing();
  const c = { kind, ringId, voice: null, ready: false, ended: false, muted: false, typing: false, lines: new Map(), said: new Map(), level: 0, startedAt: Date.now(), error: null, timer: null, seen: {} };
  S.call = c;
  S.sample = false;
  resetCallScreen();
  setPhase('connecting');
  show('call');
  c.timer = setInterval(updateStatus, 1000);
  if (S.job) renderCall(S.job, null);

  const live = () => S.call === c && !c.ended;
  const on = (fn) => (m) => {
    if (!live()) return;
    try {
      fn(c, m || {});
    } catch (err) {
      console.warn('Call screen:', err);
    }
  };
  try {
    c.voice = await window.CarfixVoice.connect({
      // The session function runs first thing inside connect, still in the tap.
      session: async () => {
        if (ringId) {
          const r = await api(`/api/od/jobs/${encodeURIComponent(S.jobId)}/rings/${encodeURIComponent(ringId)}/answer`, { method: 'POST', body: { opId: opId() } });
          if (r.ok && r.job) setJob(r.job);
          // A ring that already ended still gets a call (a status call); a missing backend doesn't.
          if (!r.ok && (r.error === 'not_built' || r.error === 'offline')) throw Object.assign(new Error(problem(r, 'Answering')), { code: r.error });
        }
        if (!S.jobId) {
          const r = await createJob();
          if (!r.ok) throw Object.assign(new Error(problem(r, 'Booking')), { code: r.error });
        }
        // Never ringId here: that field is the repair flow's reminder rings (contract section 9).
        const r = await api('/api/voice/sessions', { method: 'POST', body: { lang: S.lang, mode: 'ondemand', jobId: S.jobId } });
        if (!r.ok) throw Object.assign(new Error(problem(r, 'The call')), { code: r.code || r.error });
        return r;
      },
      role: 'customer',
      lang: S.lang,
      on: {
        ready: on(onReady),
        state: on(onState),
        say: on(onSay),
        partial: on((cc, m) => onCaller(cc, m, false)),
        final: on((cc, m) => onCaller(cc, m, true)),
        lane: on(onLane),
        hold: on(onHold),
        resumed: on((cc, m) => addLine('note', m.from === 'other_device' ? 'You moved this call to this phone.' : 'We got cut off. Picking up where we were.')),
        level: (m) => {
          c.level = Number(m && m.level) || 0;
        },
        error: on(onError),
        ended: on(onEnded),
      },
    });
  } catch (err) {
    if (!c.ended) onEnded(c, { reason: err.code || 'connection_lost', message: err.message });
    return;
  }
  if (!live()) return c.voice.hangUp();
  if (c.muted || c.typing) c.voice.mute(true);
}

function onReady(c) {
  c.ready = true;
  setPhase('listening');
  addLine('note', c.typing ? 'Type your reply below.' : 'Speak in your own words. You can talk over the assistant at any time.');
}

function onState(c, m) {
  const p = SOCKET_PHASE[m.value];
  if (!p) return;
  if (m.value === 'processing') showTyping();
  else hideTyping();
  if (m.value === 'with_person') return joinedPerson();
  if (phase() === 'connected' && m.value === 'listening') return;
  setPhase(p);
}

function onSay(c, m) {
  const text = (m.clauses || []).map((x) => x.text).join(' ').trim();
  if (!text) return;
  if (m.lang) setLangChip(m.lang);
  const line = c.lines.get(m.genId);
  if (line && line.isConnected) {
    line.textContent = `${line.textContent} ${text}`.trim();
    scrollCaptions();
  } else {
    hideTyping();
    c.lines.set(m.genId, addLine('assistant', text, m.lang));
    if (c.lines.size > 40) c.lines.delete(c.lines.keys().next().value);
  }
}

/** The caller's words: each partial/final carries the whole turn so far. */
function onCaller(c, m, done) {
  if (m.text == null) return;
  const key = m.turnSeq == null ? 'local' : m.turnSeq;
  let line = c.said.get(key);
  if (!line || !line.isConnected) {
    if (!m.text) return;
    line = addLine('caller pending', '', m.lang);
    c.said.set(key, line);
    if (c.said.size > 40) c.said.delete(c.said.keys().next().value);
  }
  line.textContent = m.text;
  if (m.lang) line.lang = m.lang;
  if (done) {
    line.classList.remove('pending');
    if (key === 'local') c.said.delete(key);
  } else if (phase() === 'listening') setPhase('hearing');
  scrollCaptions();
}

function onLane(c, m) {
  const recognition = 'SpeechRecognition' in window || 'webkitSpeechRecognition' in window;
  if (m.listen === 'client' && !recognition && !c.typing) {
    c.typing = true;
    openKeyboard(true);
    notice('This browser can’t listen. Type your replies, or open the page in Chrome to speak.');
  }
}

function onHold(c, m) {
  if (m.state === 'waiting') {
    setPhase('transfer');
    const place = m.position > 1 ? `You're number ${m.position} in line.` : "You're next in line.";
    handoverCard('Connecting you to a person', `${place} Stay on the line: they can see what you told us. If nobody is free, we'll call you back.`);
  } else if (m.state === 'connected') joinedPerson();
}

function joinedPerson() {
  hideTyping();
  setPhase('connected');
  handoverCard("You're with the CarFix team", "You're talking to a person now. They can see everything you told us.", true);
}

function handoverCard(title, text, live = false) {
  let card = $('handover');
  if (!card) {
    card = el('li', { class: 'card handover', id: 'handover' }, el('span', { class: 'tile amber' }, icon('users', 20)), el('span', {}, el('b', { id: 'handoverTitle' }), el('p', { id: 'handoverSub' })));
    $('captions').append(card);
  }
  card.classList.toggle('live', live);
  $('handoverTitle').textContent = title;
  $('handoverSub').textContent = text;
  scrollCaptions();
}

function onError(c, e) {
  if (e.code === 'no_microphone' || e.code === 'stt_unavailable') {
    c.typing = true;
    openKeyboard(true);
    notice(e.message || 'The microphone is off, so type your replies.');
    if (e.code === 'no_microphone') {
      S.noMic = true;
      if (S.job) showOptionsFor('no_mic');
    }
    return;
  }
  if (e.code === 'audio_blocked') return notice('Tap the screen to hear the assistant.');
  if (e.fatal && e.message) c.error = e.message;
}

/** The call is over: back to the job, wherever it got to. */
/** True (and counted) when an automatic rejoin is still allowed: at most 2 in 60 s, and only online. */
let rejoins = [];
function autoRejoin() {
  const now = Date.now();
  rejoins = rejoins.filter((t) => now - t < 60_000);
  if (rejoins.length >= 2 || navigator.onLine === false) return false;
  rejoins.push(now);
  return true;
}

function onEnded(c, e) {
  if (c.ended) return;
  c.ended = true;
  clearInterval(c.timer);
  hideTyping();
  openKeyboard(false);
  if (S.call === c) S.call = null;
  setPhase('ended');
  const reason = (e && e.reason) || 'ended';
  if (!c.ready) {
    notice(c.error || (e && e.message) || (reason === 'server_busy' ? 'Too many calls right now. Try again in a few seconds.' : 'We couldn’t reach CarFix. Check your internet, then try again.'), 9000);
  } else if (['connection_lost', 'server_restart', 'server_shutdown'].includes(reason)) {
    // Before paying, call back in by ourselves (twice at most in a minute): the agent reads the
    // job and carries on from the same step. After paying, the screen shows the news instead.
    if (!(S.job && AFTER_PAY.includes(S.job.state)) && autoRejoin()) {
      notice('The line dropped. Getting you back to the same call…', 4000);
      setTimeout(() => (S.call ? null : startCall(c.kind)), 1500);
      return;
    }
    notice('The call cut off. Nothing is lost: your booking is as you left it.', 8000);
  } else if (reason === 'replaced') {
    notice('This call moved to another phone.');
  }
  setTimeout(() => (S.call ? null : afterCall()), c.ready ? 700 : 0);
}

function afterCall() {
  if (S.call) return;
  setPhase('idle');
  if (!S.job) return renderWelcome();
  renderJob(S.job);
  updateRing(S.job);
  if (S.job.state === 'quoted' && !S.job.chosenOptionId) showOptionsFor(S.noMic ? 'no_mic' : 'call_dropped');
  refetch();
}

function hangUp() {
  const c = S.call;
  if (S.sample) {
    S.sample = false;
    setPhase('idle');
    return renderJob(S.job);
  }
  if (!c) return afterCall();
  if (c.voice) c.voice.hangUp();
  else onEnded(c, { reason: 'hangup' });
}

/** The call screen, kept in step with the job: the cards (backup only), Pay, and news. */
function renderCall(job, prev) {
  const c = S.call;
  const list = $('captions');
  // The option cards: only when the job says so (pick.onScreen), until one is chosen.
  const wantCards = job.state === 'quoted' && !job.chosenOptionId && job.pick && job.pick.onScreen && (job.options || []).length;
  let cards = $('callCards');
  if (wantCards) {
    const fresh = el('li', { class: 'pick-li', id: 'callCards' }, optionCards(job, { inCall: true }));
    if (cards) cards.replaceWith(fresh);
    else {
      list.append(fresh);
      scrollCaptions();
    }
  } else if (cards) cards.remove();

  // Pay: once an option is chosen (by voice or a tap) and not yet paid.
  const chosen = job.state === 'quoted' ? chosenOf(job) : null;
  const bar = $('payBar');
  if (chosen) {
    bar.replaceChildren(
      el('span', { class: 'paybar-text' }, el('small', { text: 'You picked' }), el('b', { text: chosen.title })),
      el('button', { type: 'button', class: 'btn primary small', onclick: openPay }, `Pay ${money(chosen.payNowPaise)}`),
    );
    bar.hidden = false;
  } else bar.hidden = true;

  // News during the call, once each.
  const seen = c ? c.seen : (S.sampleSeen ||= {});
  const was = prev || {};
  // Only changes seen during the call are news (prev is null when the call screen opens).
  if (prev && job.payment && job.payment.status === 'paid' && !seen.paid && was.payment && was.payment.status !== 'paid') {
    seen.paid = true;
    addLine('note news', `Paid ${money(paidPaise(job))}. Finding your mechanic…`);
  }
  if (['assigned', 'en_route'].includes(job.state) && job.partner && !seen[`a-${job.partner.id}`] && prev && !['assigned', 'en_route'].includes(was.state)) {
    seen[`a-${job.partner.id}`] = true;
    addLine('note news', `${job.partner.firstName} is coming. ${etaText(job)}.`);
  }
  if (S.noMic && c) showOptionsFor('no_mic');
  if (S.sample) show('call');
}

/** A fixture in draft or quoted is shown as the call screen, still, with no call running. */
function renderSampleCall(job) {
  S.sample = true;
  resetCallScreen();
  setPhase('sample');
  addLine('note', 'Sample job. On a real call, the assistant’s words show here as live captions, and it reads the options out.');
  if (job.state === 'quoted' && !(job.pick && job.pick.onScreen)) addLine('note', 'The options show on screen only if voice isn’t working. Tap End to see the screen after a dropped call.');
  renderCall(job, null);
  show('call');
}

/* ---------- the turn bar's wave ---------- */

function startWave() {
  const bars = [...$('wave').children];
  const shape = [0.35, 0.55, 0.8, 0.6, 1, 0.7, 0.95, 0.6, 0.8, 0.5, 0.35];
  let level = 0;
  const frame = (now) => {
    requestAnimationFrame(frame);
    if (app.dataset.screen !== 'call') return;
    const c = S.call;
    const active = phase() === 'speaking' || (['listening', 'hearing'].includes(phase()) && c && !c.muted && !c.typing);
    const raw = active && c ? Math.min(1, c.level * 4) : 0;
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

/* ---------- CarFix is calling ---------- */

const RING_WHY = {
  assigned: 'Your mechanic is on the way',
  late: 'About a delay',
  no_partner: 'About finding your mechanic',
  partner_cancelled: 'About your mechanic',
};

function updateRing(job) {
  const ring = (job.rings || []).find((r) => r.state === 'ringing' && !S.handledRings.has(r.id));
  // One call at a time: news while a call is open is said in that call.
  if (!ring || S.call) return stopRing();
  $('ringWhy').textContent = RING_WHY[(ring.reasons || [])[0]] || `About your ${String(SERVICE[job.service] || 'booking').toLowerCase()}`;
  if (S.ring && S.ring.id === ring.id) return;
  stopRing();
  S.ring = { id: ring.id, timer: setTimeout(() => missRing(ring.id), RING_MS) };
  $('ring').hidden = false;
  ringtone(true);
}

function stopRing() {
  if (S.ring) clearTimeout(S.ring.timer);
  S.ring = null;
  $('ring').hidden = true;
  ringtone(false);
}

/** No answer on this page: the news stays on screen as a card. */
function missRing(id) {
  S.handledRings.add(id);
  stopRing();
  if (S.job && !S.call) renderJob(S.job);
}

function declineRing() {
  const ring = S.ring;
  if (!ring) return;
  S.handledRings.add(ring.id);
  stopRing();
  if (S.fixture) {
    setJob({ ...S.job, rings: S.job.rings.map((r) => (r.id === ring.id ? { ...r, state: 'declined', endedAt: new Date().toISOString() } : r)) }, 'sample');
    return;
  }
  api(`/api/od/jobs/${encodeURIComponent(S.jobId)}/rings/${encodeURIComponent(ring.id)}/decline`, { method: 'POST', body: { opId: opId() } }).then((r) => {
    if (r.ok && r.job) setJob(r.job);
  });
  if (S.job) renderJob(S.job);
}

function answerRing() {
  const ring = S.ring;
  if (!ring) return;
  S.handledRings.add(ring.id);
  stopRing();
  if (S.fixture) {
    notice('This is a sample job, so no call starts. On a real job, the call opens with the news.');
    setJob({ ...S.job, rings: S.job.rings.map((r) => (r.id === ring.id ? { ...r, state: 'answered' } : r)) }, 'sample');
    return;
  }
  startCall('ring', { ringId: ring.id });
}

/* A ringtone made in the browser (no file), and vibration where allowed. The visual ring always shows. */
let audioCtx = null;
let toneTimer = null;

function unlockAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  } catch {
    audioCtx = null;
  }
}

function ringOnce() {
  // Vibration is allowed only after a tap on the page.
  if (navigator.vibrate && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) {
    try {
      navigator.vibrate([400, 200, 400]);
    } catch {
      /* not allowed */
    }
  }
  if (!audioCtx || audioCtx.state !== 'running') return;
  const t0 = audioCtx.currentTime;
  const gain = audioCtx.createGain();
  gain.gain.setValueAtTime(0, t0);
  gain.connect(audioCtx.destination);
  [0, 0.6].forEach((start) => {
    gain.gain.setValueAtTime(0, t0 + start);
    gain.gain.linearRampToValueAtTime(0.12, t0 + start + 0.03);
    gain.gain.setValueAtTime(0.12, t0 + start + 0.4);
    gain.gain.linearRampToValueAtTime(0, t0 + start + 0.45);
  });
  [440, 480].forEach((hz) => {
    const osc = audioCtx.createOscillator();
    osc.frequency.value = hz;
    osc.connect(gain);
    osc.start(t0);
    osc.stop(t0 + 1.1);
  });
}

function ringtone(on) {
  clearInterval(toneTimer);
  toneTimer = null;
  if (!on) {
    if (navigator.vibrate && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) {
      try {
        navigator.vibrate(0);
      } catch {
        /* ignore */
      }
    }
    return;
  }
  ringOnce();
  toneTimer = setInterval(ringOnce, 3000);
}

/* ---------- set-up ---------- */

function wire() {
  $('shareBtn').addEventListener('click', mainButton);
  $('typeAddr').addEventListener('click', toggleAddress);
  $('addrForm').addEventListener('submit', callWithAddress);
  $('muteBtn').addEventListener('click', () => setMuted(!(S.call && S.call.muted)));
  $('keyboardBtn').addEventListener('click', () => openKeyboard($('typeForm').hidden));
  $('typeForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('typeInput').value.trim();
    const c = S.call;
    if (!text || !c || !c.voice || !c.ready) return;
    if (c.voice.sendText(text)) $('typeInput').value = '';
  });
  $('turn').addEventListener('click', () => {
    const c = S.call;
    if (c && c.voice && phase() === 'speaking') c.voice.interrupt();
  });
  $('endBtn').addEventListener('click', hangUp);
  $('ringAnswer').addEventListener('click', answerRing);
  $('ringDecline').addEventListener('click', declineRing);
  $('sheet').addEventListener('click', (e) => {
    if (e.target === $('sheet')) closePay();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && S.pay) closePay();
  });
  // Sound for a later ring needs a touch first: any tap on the page unlocks it.
  document.addEventListener('pointerdown', unlockAudio, { passive: true });
  // The minutes count down between updates.
  setInterval(() => {
    if (S.job && !S.call && !S.sample && app.dataset.screen === 'job' && ['assigned', 'en_route'].includes(S.job.state) && !S.pay) renderJob(S.job);
  }, 30_000);
}

async function boot() {
  fillIcons();
  wire();
  startWave();
  if (S.at) S.loc = { lat: S.at.lat, lng: S.at.lng, via: 'web' };

  if (S.fixture) {
    const r = await api(`/api/od/fixtures/${encodeURIComponent(S.fixture)}`);
    if (!r.ok || !r.job) {
      notice(`No sample job called "${S.fixture}".`, 0);
      S.fixture = null;
      return renderWelcome();
    }
    const job = r.job;
    if (params.has('cards') && job.state === 'quoted') job.pick = { ...job.pick, onScreen: true, reason: job.pick.reason || 'asked' };
    S.job = job;
    S.jobId = job.id;
    follow(job.id); // POST /api/od/dev/replay {jobId: "fx-<name>"} plays on this page
    const handedOver = activeFlag(job, 'safety') || activeFlag(job, 'handover');
    if (['draft', 'quoted'].includes(job.state) && !handedOver) renderSampleCall(job);
    else render(null);
    return;
  }

  const qr = code ? api(`/api/od/q/${encodeURIComponent(code)}`) : Promise.resolve(null);
  const savedId = savedJobId();
  const saved = savedId ? api(`/api/od/jobs/${encodeURIComponent(savedId)}`) : Promise.resolve(null);
  const prices = api('/api/od/services');
  const [q, s, sv] = await Promise.all([qr, saved, prices]);
  if (q && q.ok) S.q = { car: q.car, customer: q.customer || null };
  if (sv && sv.ok && sv.services) S.services = sv;
  if (s && s.ok && s.job) {
    const job = s.job;
    const old = ENDED.includes(job.state) && Date.now() - Date.parse(job.updatedAt || 0) > 6 * 3600_000;
    if (!old) {
      setJob(job);
      follow(job.id);
      if (job.state === 'quoted' && !job.chosenOptionId) showOptionsFor('call_dropped');
      return;
    }
  }
  if (savedId) forgetJob();
  renderWelcome();
}

boot();
