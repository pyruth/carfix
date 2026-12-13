/*
  CarFix service desk: On demand (car wash, breakdown help, battery).
  W6 owns this file (docs/ondemand/PLAN.md; contract sections 6 and 10).

  Two tabs:
    #ondemand, #ondemand/jobs/<jobId>      Jobs: a live, read-only list
        (GET /api/od/desk/jobs, then the desk stream /api/od/desk/stream).
        A row opens the timeline, the waves and offers, the rings and the
        calls about the job (which open in Voice learning).
    #ondemand/voice, #ondemand/voice/<callId>   Voice learning: the voice
        numbers per language, the calls worst first with points and reasons,
        one call's transcript (English under each line, how each caller turn
        was understood, the missed words), lessons, missed words, export.

  The page keeps its own live line to /api/od/desk/stream while it's open
  (job.updated carries the whole job; call.summary and call.lesson mean the
  learning numbers changed). The desk's 10 s refresh only re-fetches the jobs
  when that line is down. Desk actions on jobs come later.

  Charts use the classes in insights.css (ins-bars, ins-split, ins-key), the
  same marks as the Analytics page.
*/

import { h, icon, api, state, page, go, pageHead, card, empty, tabs, tile, chip, btn, label, drawer, toast, sinceEl, timeOf, when, clockText, inr, num, cap, plural } from './core.js';
import { staffHeaders, staffQuery } from '../staff-session.js';

const COLORS = { green: '#0F7A5A', light: '#9FD0BB', rest: '#D9D2C4', blue: '#5B6FB5', amber: '#C98A1B', plum: '#A0527A', red: '#C8372D' };
const LANGS = ['en', 'hi', 'kn', 'ta', 'te'];
export const LANG = { en: 'English', hi: 'Hindi', kn: 'Kannada', ta: 'Tamil', te: 'Telugu' };
export const SERVICE = { wash: 'Car wash', breakdown: 'Breakdown', battery: 'Battery' };
const JOB_STATE = {
  draft: ['Draft', 'grey'],
  quoted: ['Quoted', 'grey'],
  paid: ['Paid', 'amber'],
  dispatching: ['Finding a mechanic', 'amber'],
  assigned: ['Mechanic found', 'green'],
  en_route: ['On the way', 'green'],
  arrived: ['Arrived', 'green'],
  started: ['Working', 'green'],
  extra_pending: ['Extra work', 'amber'],
  completed: ['Done', 'green-soft'],
  rated: ['Rated', 'green-soft'],
  no_partner: ['No one free', 'red'],
  partner_cancelled: ['Mechanic cancelled', 'red'],
  cancelled: ['Cancelled', 'grey'],
  refunded: ['Refunded', 'grey'],
};
const DONE = new Set(['completed', 'rated', 'cancelled', 'refunded']);
const FLAG = { safety: 'Not safe', handover: 'Handed over', no_partner: 'No one free', partner_cancelled: 'Mechanic cancelled', late: 'Running late', payment_failed: 'Payment failed', cancelled_after_assign: 'Cancelled after assign', out_of_area: 'Out of area', otp_locked: 'OTP locked' };
const RING = { ringing: ['Ringing', 'amber'], answered: ['Answered', 'green'], declined: ['Declined', 'grey'], missed: ['Missed', 'red'], spoken_in_call: ['Said in a call', 'green-soft'] };
const RING_REASON = { assigned: 'mechanic found', late: 'running late', no_partner: 'no one free', partner_cancelled: 'mechanic cancelled' };
export const OUTCOME = { paid: ['Paid', 'green'], picked_not_paid: ['Picked, not paid', 'amber'], quoted_not_picked: ['Quoted, not picked', 'amber'], cancelled: ['Cancelled', 'grey'], handover: ['Handed to a person', 'amber'], status_given: ['Status given', 'green-soft'], keep_trying: ['Keep trying', 'grey'], dropped: ['Dropped', 'red'], hung_up: ['Hung up', 'red'] };
const KIND = { booking: 'Booking', status: 'Status call', ring: 'CarFix called' };
const TAG = { rules_words: 'Rules words', prompt: 'Prompt', speech_to_text: 'Speech to text', speed: 'Speed', flow: 'Flow', other: 'Other' };
const BACKUP = { not_understood: 'Not understood', silence: 'Silence', weak_connection: 'Weak connection', call_dropped: 'Call dropped', no_mic: 'No microphone', asked: 'Caller asked' };
const HANDOVER = { safety: 'Safety', asked: 'Asked for a person', out_of_scope: 'Out of scope', payment_failed: 'Payment failed', not_understood: 'Not understood', cancel_after_arrival: 'Cancel after arrival', other: 'Other' };
const STAGE = { service: 'Service', safety: 'Safety', details: 'Details', pick: 'Picking', yes_no: 'Yes or no', status: 'Status', cancel: 'Cancel', other: 'Other' };
const RANGES = [
  { id: 'today', text: 'Today' },
  { id: 'week', text: 'This week' },
  { id: 'all', text: 'All' },
];

const view = (state.cache.ondemand ||= {
  tab: 'jobs',
  jobs: null,
  jobsSource: '',
  jobsError: '',
  jobFilter: 'open',
  partners: null,
  range: 'week',
  learn: null, // { voice, calls, lessons, missed }
  learnError: '',
  learnKey: '',
  sort: 'worst',
  lang: '',
  outcome: '',
  lessonTab: 'open',
  jobCalls: null, // every call, newest first, for the job drawer
  openJob: null,
  openCall: null,
});

/* ---------- small words ---------- */

const ms = (iso) => (iso ? Date.parse(iso) : 0);
const rupees = (paise) => inr((Number(paise) || 0) / 100);
const words = (id) => cap(String(id || '').replace(/_/g, ' '));
const pct = (x) => (x == null ? '–' : `${Math.round(x * 100)}%`);
const secs = (msv) => (msv == null ? '–' : `${(msv / 1000).toFixed(1)} s`);
const ptsText = (p) => `${p % 1 ? p.toFixed(1) : p} ${p === 1 ? 'point' : 'points'}`;
const opId = () => (crypto.randomUUID ? crypto.randomUUID() : `op-${Date.now()}-${Math.random().toString(36).slice(2)}`);
const tone = (map, key, fallback = 'grey') => (map[key] ? map[key][1] : fallback);
const text = (map, key) => (map[key] ? map[key][0] : words(key));
const ptsTone = (p) => (p >= 5 ? 'red' : p >= 2 ? 'amber' : p > 0 ? 'grey' : 'green-soft');
const closeX = () => h('button', { type: 'button', class: 'ops-x', 'aria-label': 'Close', on: { click: () => drawer.close() } }, icon('x', 20));
const rows = (list) => h('div', { class: 'ops-rows' }, list.filter(Boolean).map(([k, v]) => h('div', { class: 'ops-row' }, h('span', { class: 'k' }, k), h('span', { class: v ? 'v' : 'v none' }, v || '—'))));
const section = (title, right, ...kids) => card('ins-card', h('div', { class: 'ins-card-head' }, label(title), right || null), ...kids);
const fill = (el, kids) => el && el.replaceChildren(...[kids].flat(Infinity).filter((k) => k != null && k !== false));

/* ---------- charts (the same marks as insights.js) ---------- */

const key = (color, t, value) => h('span', { class: 'ins-key' }, h('span', { class: 'ins-swatch', style: { background: color } }), t, value != null ? h('b', {}, value) : null);

/** Rows of horizontal bars: [{ label, n, sub? }]. */
function barRows(list, { color = COLORS.green, width = 150, format = num } = {}) {
  if (!list.length) return h('p', { class: 'ins-small' }, 'None.');
  const top = Math.max(1, ...list.map((r) => r.n));
  return h(
    'div',
    { class: 'ins-bars', style: { '--name-w': `${width}px` } },
    list.map((r) =>
      h(
        'div',
        { class: 'ins-bar-row', title: `${r.label}: ${format(r.n)}` },
        h('span', { class: 'ins-bar-name' }, r.label, r.sub ? h('small', {}, r.sub) : null),
        h('span', { class: 'ins-track' }, h('span', { style: { width: `${(r.n / top) * 100}%`, background: r.color || color } })),
        h('b', {}, format(r.n)),
      ),
    ),
  );
}

/** A 100% bar split into parts: [{ name, value, color }]. */
function split(parts, heightPx = 18) {
  const total = parts.reduce((a, p) => a + p.value, 0);
  if (!total) return h('div', { class: 'ins-split od-split-empty', style: { height: `${heightPx}px` } });
  return h(
    'div',
    { class: 'ins-split', style: { height: `${heightPx}px` } },
    parts.filter((p) => p.value > 0).map((p) => h('span', { title: `${p.name}: ${num(p.value)} (${Math.round((100 * p.value) / total)}%)`, style: { flex: String(p.value / total), background: p.color } })),
  );
}

const fromTally = (obj, names, color) =>
  Object.entries(obj || {})
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => ({ label: names[k] || words(k), n, color }));

/* ---------- the live line: /api/od/desk/stream ---------- */

const EVENT_TYPES = ['job.updated', 'dispatch.wave', 'dispatch.offer', 'dispatch.answer', 'job.assigned', 'partner.moved', 'job.flagged', 'job.resolved', 'call.summary', 'call.lesson'];
const live = { es: null, open: false, drawJobs: null, learn: null };
/** Other pages listen for each call.summary here (the Voice AI page: its "Latest call"). */
export const summaryListeners = new Set();
/** The pages that keep this live line open: On demand, and Voice AI (it shows the jobs board). */
const LIVE_PAGES = ['ondemand', 'voiceai'];

export function ensureStream() {
  if (live.es && live.es.readyState !== 2) return;
  live.es = new EventSource(`/api/od/desk/stream?${staffQuery()}`);
  live.es.onopen = () => {
    live.open = true;
    drawPill();
  };
  live.es.onerror = () => {
    live.open = false;
    drawPill();
  };
  for (const type of EVENT_TYPES) live.es.addEventListener(type, onEvent);
}

function closeStream() {
  if (live.es) live.es.close();
  live.es = null;
  live.open = false;
}

window.addEventListener('hashchange', () => {
  const p = location.hash.replace(/^#/, '').split('/')[0];
  if (p && !LIVE_PAGES.includes(p)) closeStream();
});

const onPage = () => LIVE_PAGES.includes(state.route.page);
const onVoiceAi = () => state.route.page === 'voiceai';
/** A call link: on the Voice AI page it opens there, elsewhere in Voice learning. */
const goCall = (callId) => (onVoiceAi() ? go('voiceai', 'calls', callId) : go('ondemand', 'voice', callId));

function onEvent(msg) {
  if (!onPage()) return closeStream();
  let e;
  try {
    e = JSON.parse(msg.data);
  } catch {
    return;
  }
  const job = e.data && e.data.job;
  if (job && job.id) upsertJob(job);
  else if (e.type === 'partner.moved' && e.jobId) movePartner(e.jobId, e.data || {});
  if (e.type === 'call.summary') {
    for (const fn of summaryListeners) {
      try {
        fn(e.data || {});
      } catch (err) {
        console.warn('[ondemand] a call.summary listener failed', err);
      }
    }
  }
  if (e.type === 'call.summary' || e.type === 'call.lesson') {
    view.learnKey = '';
    view.jobCalls = null;
    clearTimeout(live.learn);
    live.learn = setTimeout(() => {
      if (view.tab === 'voice' && state.route.page === 'ondemand') loadLearning();
      const callId = e.data && (e.data.callId || (e.data.summary && e.data.summary.callId) || (e.data.lesson && e.data.lesson.callId));
      if (view.openCall && callId === view.openCall) reloadCall(callId);
    }, 300);
  }
}

function upsertJob(job) {
  if (!view.jobs) view.jobs = [];
  const i = view.jobs.findIndex((j) => j.id === job.id);
  if (i >= 0) {
    if ((view.jobs[i].version || 0) > (job.version || 0)) return; // an older copy
    view.jobs[i] = job;
  } else view.jobs.unshift(job);
  scheduleJobs();
  if (view.openJob === job.id) refreshJobDrawer();
}

function movePartner(jobId, d) {
  const j = view.jobs && view.jobs.find((x) => x.id === jobId);
  if (!j || !j.partner) return;
  for (const k of ['km', 'etaMin', 'etaAt', 'lat', 'lng']) if (d[k] != null) j.partner[k] = d[k];
  scheduleJobs();
}

function scheduleJobs() {
  clearTimeout(live.drawJobs);
  live.drawJobs = setTimeout(drawJobs, 120);
}

/** Draw the jobs board wherever it is showing: On demand's Jobs tab, or the Voice AI page's Live tab. */
function drawJobs() {
  if (onVoiceAi()) fill(document.getElementById('va-jobs'), jobsBody());
  else if (state.route.page === 'ondemand' && view.tab === 'jobs') drawBody();
}

function drawPill() {
  const el = document.getElementById('od-pill');
  if (el) el.replaceWith(pill());
}
export const pill = () => h('span', { id: 'od-pill', class: `live-pill ${live.open ? '' : 'off'}`.trim(), title: 'On-demand events, live' }, h('span', { class: 'dot' }), live.open ? 'Live' : 'Connecting…');

/* ---------- loading ---------- */

export async function loadJobs() {
  try {
    const r = await api('/api/od/desk/jobs');
    view.jobs = r.jobs || [];
    view.jobsSource = r.source || '';
    view.jobsError = '';
  } catch (err) {
    view.jobsError = err.message;
  }
  drawJobs();
  if (view.openJob) refreshJobDrawer();
}

export async function loadPartners() {
  if (view.partners) return;
  try {
    const r = await api('/api/od/partners');
    view.partners = Object.fromEntries((r.partners || []).map((p) => [p.id, p]));
  } catch {
    view.partners = {};
  }
}

const callsPath = () => `/api/od/desk/calls?range=${view.range}&sort=${view.sort}&limit=50${view.lang ? `&lang=${view.lang}` : ''}${view.outcome ? `&outcome=${view.outcome}` : ''}`;

async function loadLearning() {
  const q = `range=${view.range}`;
  const want = `${q}|${view.sort}|${view.lang}|${view.outcome}`;
  try {
    const [voice, calls, lessons, missed] = await Promise.all([api(`/api/od/desk/voice?${q}`), api(callsPath()), api('/api/od/desk/lessons'), api(`/api/od/desk/learning/missed?${q}`)]);
    view.learn = { voice, calls, lessons: lessons.lessons || [], missed: missed.missed || [] };
    view.learnError = '';
    view.learnKey = want;
  } catch (err) {
    view.learnError = err.message;
  }
  if (onPage() && view.tab === 'voice') drawBody();
}

async function loadCalls() {
  try {
    const calls = await api(callsPath());
    if (view.learn) view.learn.calls = calls;
  } catch (err) {
    toast(err.message, 'red');
  }
  const box = document.getElementById('od-calls');
  if (box) box.replaceWith(callsCard());
}

async function loadJobCalls() {
  if (view.jobCalls) return view.jobCalls;
  try {
    const r = await api('/api/od/desk/calls?range=all&sort=newest&limit=500');
    view.jobCalls = r.calls || [];
  } catch {
    view.jobCalls = [];
  }
  return view.jobCalls;
}

/* ---------- the page ---------- */

function render(main, params) {
  const [tab, id] = params;
  view.tab = tab === 'voice' ? 'voice' : 'jobs';
  ensureStream();
  main.replaceChildren(
    pageHead('On demand', 'Car wash, breakdown help and battery: every job, and how the voice agent is doing.', [
      pill(),
      tabs(
        [
          { id: 'jobs', text: 'Jobs', n: view.jobs ? view.jobs.filter((j) => !DONE.has(j.state)).length : null },
          { id: 'voice', text: 'Voice learning' },
        ],
        view.tab,
        (t) => go('ondemand', t),
      ),
    ]),
    h('div', { id: 'od-body', class: 'od-page' }, body()),
  );
  if (view.tab === 'jobs') {
    if (!view.jobs) loadJobs();
    loadPartners();
    if (id) openJob(id);
  } else {
    if (view.learnKey !== `range=${view.range}|${view.sort}|${view.lang}|${view.outcome}`) loadLearning();
    if (id) openCall(id);
  }
}

/** The desk's 10 s refresh: only needed when the live line is down. */
export function refresh() {
  if ((view.tab === 'jobs' || onVoiceAi()) && !live.open) loadJobs();
  if (!live.es || live.es.readyState === 2) ensureStream();
}

function drawBody() {
  fill(document.getElementById('od-body'), body());
}

const body = () => (view.tab === 'jobs' ? jobsBody() : voiceBody());

page('ondemand', { render, refresh });

/* ====================================================================== */
/* Jobs                                                                    */
/* ====================================================================== */

const needsEye = (j) => (j.flags || []).some((f) => !f.resolvedAt) || (j.rings || []).some((r) => r.state === 'ringing') || ['no_partner', 'partner_cancelled'].includes(j.state);
const FILTERS = [
  { id: 'open', text: 'Open', test: (j) => !DONE.has(j.state) },
  { id: 'attention', text: 'Needs a look', test: needsEye },
  { id: 'done', text: 'Done or cancelled', test: (j) => DONE.has(j.state) },
  { id: 'all', text: 'All', test: () => true },
];

const lastStep = (j) => (j.timeline && j.timeline.length ? j.timeline[j.timeline.length - 1] : null);
const isLate = (p) => Boolean(p && p.etaAt && p.promisedEtaAt && ms(p.etaAt) - ms(p.promisedEtaAt) >= 10 * 60_000);

export function jobsBody() {
  if (view.jobsError && !view.jobs) return card('', empty('Couldn’t load the jobs', view.jobsError), h('div', { class: 'od-center' }, btn('Try again', { kind: 'outline', size: 'sm', on: loadJobs })));
  if (!view.jobs) return h('div', { class: 'ins-loading' }, h('span', { class: 'ins-spinner' }), 'Loading the jobs…');
  const all = [...view.jobs].sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
  const f = FILTERS.find((x) => x.id === view.jobFilter) || FILTERS[0];
  const list = all.filter(f.test);
  return [
    h(
      'div',
      { class: 'od-toolbar' },
      tabs(
        FILTERS.map((x) => ({ id: x.id, text: x.text, n: all.filter(x.test).length })),
        f.id,
        (id) => {
          view.jobFilter = id;
          drawJobs();
        },
      ),
      view.jobsSource === 'fixtures' ? h('span', { class: 'ins-sample', title: 'The jobs backend isn’t merged yet: these are the sample jobs in contracts/fixtures/ondemand' }, 'Sample jobs') : null,
      h('span', { class: 'muted od-note' }, 'Read only. Desk actions come later.'),
    ),
    card(
      'ops-table-card',
      list.length
        ? h(
            'table',
            { class: 'ops-table od-jobs' },
            h('thead', {}, h('tr', {}, ['Job', 'State', 'In state', 'Dispatch', 'Mechanic', 'Arrival', 'Flags', 'Rings'].map((t) => h('th', {}, t)))),
            h('tbody', {}, list.map(jobRow)),
          )
        : empty(f.id === 'attention' ? 'Nothing needs a look' : 'No jobs here', f.id === 'open' ? 'New jobs show here as soon as a caller starts one.' : null),
    ),
  ];
}

function jobRow(j) {
  const step = lastStep(j);
  const p = j.partner;
  const flags = (j.flags || []).filter((x) => !x.resolvedAt);
  const ring = (j.rings || []).at(-1);
  const d = j.dispatch || {};
  const wave = (d.waves || []).at(-1);
  const open = () => (onVoiceAi() ? openJob(j.id) : go('ondemand', 'jobs', j.id));
  return h(
    'tr',
    { class: `click ${needsEye(j) ? 'od-eye' : ''}`.trim(), tabindex: '0', on: { click: open, keydown: (e) => e.key === 'Enter' && open() } },
    h('td', {}, h('b', { class: 'od-ref' }, j.ref || j.id), h('span', { class: 'od-sub' }, [SERVICE[j.service] || words(j.service), j.car && j.car.name].filter(Boolean).join(' · '))),
    h('td', {}, chip(text(JOB_STATE, j.state), tone(JOB_STATE, j.state), 'sm')),
    h('td', { class: 'muted od-nowrap' }, step ? (DONE.has(j.state) ? `since ${timeOf(ms(step.at))}` : sinceEl(ms(step.at))) : '—'),
    h('td', { class: 'od-nowrap' }, wave ? [`Wave ${wave.n} · ${wave.radiusKm} km`, h('span', { class: 'od-sub' }, [`asked ${wave.asked}`, d.round > 1 ? `round ${d.round}` : null].filter(Boolean).join(' · '))] : h('span', { class: 'muted' }, '—')),
    h('td', { class: 'od-nowrap' }, p ? [h('b', {}, p.firstName), ` ★ ${p.rating}`, p.km != null ? h('span', { class: 'od-sub' }, `${p.km} km away`) : null] : h('span', { class: 'muted' }, '—')),
    h('td', { class: 'od-nowrap' }, arrival(j)),
    h('td', {}, flags.length ? h('span', { class: 'od-chips' }, flags.map((x) => chip(FLAG[x.reason] || words(x.reason), x.reason === 'safety' ? 'red' : 'amber', 'sm'))) : h('span', { class: 'muted' }, '—')),
    h('td', { class: 'od-nowrap' }, ring ? [chip(text(RING, ring.state), tone(RING, ring.state), 'sm'), j.rings.length > 1 ? h('span', { class: 'od-sub' }, plural(j.rings.length, 'ring')) : null] : h('span', { class: 'muted' }, '—')),
  );
}

function arrival(j) {
  const p = j.partner;
  if (!p || !['assigned', 'en_route'].includes(j.state)) return h('span', { class: 'muted' }, j.state === 'arrived' || j.state === 'started' ? 'Arrived' : '—');
  return [
    h('b', { class: isLate(p) ? 'od-late' : '' }, `${p.etaMin} min`),
    h('span', { class: 'od-sub' }, `by ${timeOf(ms(p.etaAt))}${isLate(p) ? ` · promised ${timeOf(ms(p.promisedEtaAt))}` : ''}`),
  ];
}

/* ---------- one job ---------- */

function openJob(id) {
  view.openJob = id;
  const j = view.jobs && view.jobs.find((x) => x.id === id);
  if (!j) {
    if (!view.jobs) return; // loadJobs opens it once the list is here
    view.openJob = null;
    toast('That job isn’t in the list any more.');
    return;
  }
  drawer.open(h('div', { class: 'ops-drawer od-drawer', id: 'od-job-drawer' }, jobDrawer(j)), () => {
    view.openJob = null;
    if (location.hash.startsWith(`#ondemand/jobs/${encodeURIComponent(id)}`)) go('ondemand', 'jobs');
  });
  loadJobCalls().then(() => refreshJobDrawer());
  if (!view.partners) loadPartners().then(() => refreshJobDrawer());
}

function refreshJobDrawer() {
  const box = document.getElementById('od-job-drawer');
  const j = view.jobs && view.jobs.find((x) => x.id === view.openJob);
  if (!box) {
    if (view.openJob && j && !drawer.isOpen && state.route.page === 'ondemand' && view.tab === 'jobs') openJob(view.openJob);
    return;
  }
  if (!j) return;
  const panel = box.closest('.drawer-panel');
  const top = panel ? panel.scrollTop : 0;
  fill(box, jobDrawer(j));
  if (panel) panel.scrollTop = top;
}

const partnerName = (id) => (view.partners && view.partners[id] ? `${view.partners[id].firstName}${view.partners[id].area ? ` (${view.partners[id].area})` : ''}` : id);

function jobDrawer(j) {
  const opt = (j.options || []).find((o) => o.id === j.chosenOptionId);
  const p = j.partner;
  const d = j.dispatch || {};
  const flags = j.flags || [];
  const calls = (view.jobCalls || []).filter((c) => c.jobId === j.id || (j.callIds || []).includes(c.callId));
  const unknownCalls = (j.callIds || []).filter((id) => !calls.some((c) => c.callId === id));
  return [
    h('div', { class: 'ops-d-top' }, chip(text(JOB_STATE, j.state), tone(JOB_STATE, j.state)), chip(SERVICE[j.service] || words(j.service), 'grey'), h('span', { class: 'ops-d-id' }, j.ref || j.id), closeX()),
    h('div', { class: 'ops-d-title' }, h('h2', {}, [SERVICE[j.service], j.car && j.car.name].filter(Boolean).join(' · ')), h('p', {}, [j.customer && j.customer.name, j.location && j.location.address, `started ${when(ms(j.createdAt))}`].filter(Boolean).join(' · '))),
    flags.length
      ? h(
          'div',
          { class: `ops-box ${flags.some((f) => f.reason === 'safety' && !f.resolvedAt) ? 'red' : 'amber'}` },
          h('b', {}, 'Flags'),
          h('ul', { class: 'od-list' }, flags.map((f) => h('li', {}, `${FLAG[f.reason] || words(f.reason)}, ${timeOf(ms(f.at))}${f.resolvedAt ? ` · resolved ${timeOf(ms(f.resolvedAt))}` : ''}`))),
        )
      : null,
    rows([
      ['Chosen', opt ? `${opt.title} · ${rupees(opt.totalPaise)}` : j.options && j.options.length ? `${plural(j.options.length, 'option')}, none chosen yet` : null],
      ['Picked', j.pick && j.pick.via ? `By ${j.pick.via}${j.pick.onScreen ? ` · options on screen (${BACKUP[j.pick.reason] || words(j.pick.reason)})` : ''}${j.pick.heardTries ? ` · ${plural(j.pick.heardTries, 'spoken try', 'spoken tries')} not understood` : ''}` : j.pick && j.pick.onScreen ? `Options on screen (${BACKUP[j.pick.reason] || words(j.pick.reason)})` : null],
      ['Payment', j.payment && j.payment.status !== 'none' ? `${rupees(j.payment.amountPaise)} · ${words(j.payment.status)}${j.payment.mode === 'visit_fee' ? ' (visit fee)' : ''}` : 'Nothing paid'],
      ['Where', j.location ? [j.location.address, j.location.landmark].filter(Boolean).join(' · ') || `${j.location.lat}, ${j.location.lng}` : null],
      ['Mechanic', p ? `${p.firstName} ★ ${p.rating} · ${p.km} km · about ${p.etaMin} min, by ${timeOf(ms(p.etaAt))}${p.promisedEtaAt ? ` (promised ${timeOf(ms(p.promisedEtaAt))})` : ''}` : null],
      j.safety && j.safety.asked ? ['Safe?', j.safety.safe === false ? `No${j.safety.notes ? `: ${j.safety.notes}` : ''}` : j.safety.safe ? 'Yes' : 'Not answered'] : null,
      j.cancel ? ['Cancelled', `By the ${j.cancel.by}, by ${j.cancel.via} · ${words(j.cancel.reason)} · ${timeOf(ms(j.cancel.at))}`] : null,
    ]),
    label('Timeline'),
    h(
      'ol',
      { class: 'od-timeline' },
      (j.timeline || []).map((t, i, all) =>
        h('li', { class: i === all.length - 1 ? 'now' : '' }, h('span', { class: 'od-tl-dot' }), h('span', { class: 'od-tl-name' }, text(JOB_STATE, t.state)), h('span', { class: 'od-tl-by' }, `by ${t.by}`), h('span', { class: 'od-tl-at' }, timeOf(ms(t.at)))),
      ),
    ),
    label(`Dispatch${d.round > 1 ? ` · round ${d.round}` : ''}${(d.excludedPartnerIds || []).length ? ` · not asking ${d.excludedPartnerIds.map(partnerName).join(', ')}` : ''}`),
    (d.waves || []).length
      ? h(
          'table',
          { class: 'ops-table compact od-mini' },
          h('thead', {}, h('tr', {}, ['Wave', 'Within', 'Asked', 'Started', 'Took'].map((t) => h('th', {}, t)))),
          h('tbody', {}, d.waves.map((w) => h('tr', {}, h('td', {}, `Wave ${w.n}`), h('td', {}, `${w.radiusKm} km`), h('td', {}, w.asked ? String(w.asked) : h('span', { class: 'muted' }, 'nobody free')), h('td', { class: 'muted' }, timeOf(ms(w.startedAt))), h('td', { class: 'muted' }, w.endedAt ? `${Math.round((ms(w.endedAt) - ms(w.startedAt)) / 1000)} s` : 'running')))),
        )
      : h('p', { class: 'muted od-p' }, 'No waves yet.'),
    (d.offers || []).length
      ? h(
          'table',
          { class: 'ops-table compact od-mini' },
          h('thead', {}, h('tr', {}, ['Asked', 'Wave', 'Answer', 'At'].map((t) => h('th', {}, t)))),
          h('tbody', {}, d.offers.map((o) => h('tr', {}, h('td', {}, partnerName(o.partnerId)), h('td', { class: 'muted' }, String(o.wave)), h('td', {}, o.answer ? chip(o.answer === 'accepted' ? 'Took it' : words(o.answer), o.answer === 'accepted' ? 'green' : 'grey', 'sm') : h('span', { class: 'muted' }, 'waiting')), h('td', { class: 'muted' }, timeOf(ms(o.answeredAt || o.sentAt)))))),
        )
      : null,
    label('CarFix calling the customer'),
    (j.rings || []).length
      ? h(
          'ul',
          { class: 'od-rings' },
          j.rings.map((r) =>
            h(
              'li',
              {},
              chip(text(RING, r.state), tone(RING, r.state), 'sm'),
              h('span', {}, cap((r.reasons || []).map((x) => RING_REASON[x] || words(x)).join(', then '))),
              h('span', { class: 'muted' }, timeOf(ms(r.at))),
              r.callId ? btn('Open the call', { kind: 'link', on: () => goCall(r.callId) }) : null,
            ),
          ),
        )
      : h('p', { class: 'muted od-p' }, 'No calls from CarFix yet.'),
    label(`Calls about this job${calls.length ? ` · ${calls.length}` : ''}`),
    view.jobCalls == null
      ? h('p', { class: 'muted od-p' }, 'Loading…')
      : calls.length || unknownCalls.length
        ? h(
            'ul',
            { class: 'od-calls-list' },
            calls.map((c) =>
              h(
                'li',
                { class: 'click', tabindex: '0', on: { click: () => goCall(c.callId), keydown: (e) => e.key === 'Enter' && goCall(c.callId) } },
                h('span', {}, h('b', {}, KIND[c.kind] || words(c.kind)), ` in ${LANG[c.lang] || c.lang} · ${timeOf(ms(c.startedAt))}`),
                chip(text(OUTCOME, c.outcome), tone(OUTCOME, c.outcome), 'sm'),
                chip(ptsText(c.points), ptsTone(c.points), 'sm'),
                icon('chev', 16),
              ),
            ),
            unknownCalls.map((id) => h('li', { class: 'muted' }, `${id}: no summary saved yet`)),
          )
        : h('p', { class: 'muted od-p' }, 'No calls yet.'),
  ];
}

/* ====================================================================== */
/* Voice learning                                                          */
/* ====================================================================== */

function voiceBody() {
  const L = view.learn;
  const head = h(
    'div',
    { class: 'od-toolbar' },
    tabs(RANGES, view.range, (id) => {
      view.range = id;
      view.learn = null;
      drawBody();
      loadLearning();
    }),
    L && L.voice.sample ? h('span', { class: 'ins-sample', title: 'No real call summary is saved yet: these are the sample calls in contracts/fixtures/ondemand/call-summaries.json' }, 'Sample calls') : null,
    h('span', { class: 'od-grow' }),
    btn('Export Markdown', { kind: 'outline', size: 'sm', icon: 'ext', on: () => exportFile('md'), title: 'Save it as docs/ondemand/learning/<date>.md after a test day' }),
    btn('JSON', { kind: 'ghost', size: 'sm', on: () => exportFile('json') }),
  );
  if (view.learnError && !L) return [head, card('', empty('Couldn’t load the voice numbers', view.learnError), h('div', { class: 'od-center' }, btn('Try again', { kind: 'outline', size: 'sm', on: loadLearning })))];
  if (!L) return [head, h('div', { class: 'ins-loading' }, h('span', { class: 'ins-spinner' }), 'Counting…')];
  const o = L.voice.overall;
  if (!o.calls) return [head, card('', empty('No calls in this range', 'Every on-demand call leaves a summary here when it ends.'))];
  return [head, numbersBlock(L.voice), callsCard(), h('div', { class: 'od-grid2' }, lessonsCard(), missedCard())];
}

/* ---------- the numbers ---------- */

function numbersBlock(v) {
  const o = v.overall;
  const langs = LANGS.filter((l) => v.byLang[l] && v.byLang[l].calls);
  const turnParts = (n) => [
    { name: 'Rules', value: n.turns.rules, color: COLORS.green },
    { name: 'Claude', value: n.turns.claude, color: COLORS.blue },
    { name: 'Not understood', value: n.turns.unclear, color: COLORS.red },
  ];
  return [
    h(
      'div',
      { class: 'tiles' },
      tile('Calls', num(o.calls), [o.byKind.booking && plural(o.byKind.booking, 'booking'), o.byKind.status && plural(o.byKind.status, 'status call'), o.byKind.ring && `${o.byKind.ring} from CarFix`].filter(Boolean).join(' · ') || '—'),
      tile('Booked with no person', pct(o.paidNoPersonShare), o.paidJobs ? `${o.paidNoPerson} of ${plural(o.paidJobs, 'paid job')}` : 'No paid jobs yet'),
      tile('Understood by the rules', pct(o.understood.rules), o.turns.caller ? `Claude ${pct(o.understood.claude)} · not understood ${pct(o.understood.unclear)}` : 'No caller turns'),
      tile('First words', o.firstWordMs.median == null ? '–' : secs(o.firstWordMs.median), o.firstWordMs.p95 == null ? 'From the caller stopping' : `p95 ${secs(o.firstWordMs.p95)}${o.firstWordMs.p95 > 2500 ? ' · over 2.5 s' : ''}`),
    ),
    section(
      'By language',
      h('span', { class: 'ins-keys' }, key(COLORS.green, 'Rules'), key(COLORS.blue, 'Claude'), key(COLORS.red, 'Not understood')),
      h(
        'table',
        { class: 'ops-table compact od-langs' },
        h('thead', {}, h('tr', {}, ['Language', 'Calls', 'Caller turns understood', 'Unclear / call', 'Again / call', 'Screen', 'Handed over', 'p95'].map((t, i) => h('th', { class: i && i !== 2 ? 'num' : '' }, t)))),
        h(
          'tbody',
          {},
          langs.map((l) => {
            const n = v.byLang[l];
            const sum = (obj) => Object.values(obj || {}).reduce((a, x) => a + x, 0);
            return h(
              'tr',
              {},
              h('td', {}, h('b', {}, LANG[l])),
              h('td', { class: 'num' }, num(n.calls)),
              h('td', { class: 'od-split-cell' }, split(turnParts(n), 12), h('span', { class: 'od-sub' }, `${n.turns.rules} rules · ${n.turns.claude} Claude · ${n.turns.unclear} not`)),
              h('td', { class: `num ${n.perCall.unclear >= 1 ? 'od-bad' : ''}`.trim() }, String(n.perCall.unclear ?? '–')),
              h('td', { class: 'num' }, String(round1((n.perCall.sayAgain || 0) + (n.perCall.silences || 0)))),
              h('td', { class: 'num' }, num(sum(n.screenBackups))),
              h('td', { class: 'num' }, num(sum(n.handovers))),
              h('td', { class: `num ${n.firstWordMs.p95 > 2500 ? 'od-bad' : ''}`.trim() }, secs(n.firstWordMs.p95)),
            );
          }),
        ),
      ),
      h('p', { class: 'ins-small' }, '“Again” is “say that again” plus silences. p95 is the first-word delay. Red: over one unclear turn a call, or over 2.5 s.'),
    ),
    h(
      'div',
      { class: 'od-grid2' },
      section(
        'Picks',
        null,
        split([
          { name: 'By voice', value: o.picks.voice, color: COLORS.green },
          { name: 'On screen', value: o.picks.screen, color: COLORS.amber },
        ]),
        h('div', { class: 'ins-keys' }, key(COLORS.green, 'By voice', num(o.picks.voice)), key(COLORS.amber, 'On screen', num(o.picks.screen))),
        label('Options sent to the screen'),
        barRows(fromTally(o.screenBackups, BACKUP, COLORS.amber), { width: 130 }),
      ),
      section(
        'Speech and Claude',
        null,
        rows([
          ['Claude timeouts', num(o.claudeTimeouts)],
          ['Fallback replies', num(o.fallbackReplies)],
          ['Speech-to-text failures', num(o.sttFailures)],
          ['Browser speech', `${pct(o.browserSpeechShare)} of calls`],
          ['Per call', `${o.perCall.unclear} unclear · ${o.perCall.sayAgain} say again · ${o.perCall.silences} silences`],
        ]),
      ),
    ),
    h(
      'div',
      { class: 'od-grid2' },
      section('Handed to a person', h('span', { class: 'muted od-small' }, `${o.dropped} dropped · ${o.hungUp} hung up`), barRows(fromTally(o.handovers, HANDOVER, COLORS.plum))),
      section(
        'CarFix calling customers',
        null,
        barRows(
          ['answered', 'spoken_in_call', 'declined', 'missed', 'ringing'].map((k) => ({ label: text(RING, k), n: o.rings[k] || 0, color: k === 'missed' ? COLORS.red : k === 'declined' ? COLORS.rest : COLORS.green })),
          { width: 130 },
        ),
      ),
    ),
  ];
}
const round1 = (x) => Math.round(x * 10) / 10;

/* ---------- the calls, worst first ---------- */

function callsCard() {
  const c = (view.learn && view.learn.calls) || { calls: [] };
  const select = (value, options, onPick, aria) =>
    h(
      'select',
      { class: 'od-select', 'aria-label': aria, on: { change: (e) => onPick(e.target.value) } },
      options.map(([v, t]) => h('option', { value: v, selected: v === value }, t)),
    );
  return h(
    'section',
    { class: 'card ops-table-card', id: 'od-calls' },
    h(
      'div',
      { class: 'ins-card-head pad' },
      label('Calls'),
      h(
        'div',
        { class: 'od-tools' },
        select(view.lang, [['', 'Every language'], ...LANGS.map((l) => [l, LANG[l]])], (v) => {
          view.lang = v;
          loadCalls();
        }, 'Language'),
        select(view.outcome, [['', 'Every outcome'], ...Object.keys(OUTCOME).map((k) => [k, OUTCOME[k][0]])], (v) => {
          view.outcome = v;
          loadCalls();
        }, 'Outcome'),
        tabs(
          [
            { id: 'worst', text: 'Worst first' },
            { id: 'newest', text: 'Newest' },
          ],
          view.sort,
          (id) => {
            view.sort = id;
            loadCalls();
          },
        ),
      ),
    ),
    c.calls.length
      ? h(
          'table',
          { class: 'ops-table od-calls' },
          h('thead', {}, h('tr', {}, ['When', 'Language', 'Call', 'Outcome', 'Points', 'Why', 'Lessons'].map((t, i) => h('th', { class: i === 4 ? 'num' : '' }, t)))),
          h(
            'tbody',
            {},
            c.calls.map((s) => {
              const open = () => go('ondemand', 'voice', s.callId);
              return h(
                'tr',
                { class: 'click', tabindex: '0', on: { click: open, keydown: (e) => e.key === 'Enter' && open() } },
                h('td', { class: 'muted od-nowrap' }, when(ms(s.startedAt))),
                h('td', {}, LANG[s.lang] || s.lang),
                h('td', {}, h('b', {}, KIND[s.kind] || words(s.kind)), h('span', { class: 'od-sub' }, [SERVICE[s.service] || 'No service yet', clockText(s.seconds)].join(' · '))),
                h('td', {}, chip(text(OUTCOME, s.outcome), tone(OUTCOME, s.outcome), 'sm')),
                h('td', { class: 'num' }, chip(String(s.points), ptsTone(s.points), 'sm')),
                h('td', { class: 'od-why' }, s.reasons.length ? s.reasons.join(' · ') : h('span', { class: 'muted' }, 'A clean call')),
                h('td', { class: 'muted od-nowrap' }, s.lessons ? `${s.openLessons} open${s.lessons > s.openLessons ? ` · ${s.lessons - s.openLessons} fixed` : ''}` : '—'),
              );
            }),
          ),
        )
      : empty('No calls match', 'Try every language or every outcome.'),
  );
}

/* ---------- lessons ---------- */

/** The lessons alone, for a page that doesn't load the whole Voice learning tab (Voice AI's Quality tab). */
export async function loadLessons() {
  const r = await api('/api/od/desk/lessons');
  view.lessonsOnly = r.lessons || [];
  if (view.learn) view.learn.lessons = view.lessonsOnly;
  return view.lessonsOnly;
}

export function lessonsCard() {
  const all = (view.learn && view.learn.lessons) || view.lessonsOnly || [];
  const open = all.filter((l) => !l.fixed);
  const fixed = all.filter((l) => l.fixed);
  const list = view.lessonTab === 'fixed' ? fixed : open;
  return h(
    'section',
    { class: 'card ins-card', id: 'od-lessons' },
    h(
      'div',
      { class: 'ins-card-head' },
      label('Lessons'),
      tabs(
        [
          { id: 'open', text: 'Open', n: open.length },
          { id: 'fixed', text: 'Fixed', n: fixed.length },
        ],
        view.lessonTab,
        (id) => {
          view.lessonTab = id;
          document.getElementById('od-lessons').replaceWith(lessonsCard());
        },
      ),
    ),
    list.length ? h('ul', { class: 'od-lessons' }, list.map((l) => lessonItem(l, true))) : h('p', { class: 'muted od-p' }, view.lessonTab === 'fixed' ? 'Nothing fixed yet.' : 'No open lessons. Open a call to write one.'),
  );
}

function lessonItem(l, withCall) {
  return h(
    'li',
    { class: `od-lesson ${l.fixed ? 'fixed' : ''}`.trim() },
    h('div', { class: 'od-lesson-top' }, chip(TAG[l.tag] || words(l.tag), l.tag === 'rules_words' ? 'blue' : 'grey', 'sm'), l.fixed ? chip('Fixed', 'green', 'sm') : null, h('span', { class: 'muted od-small' }, [l.by, l.at && when(ms(l.at))].filter(Boolean).join(' · '))),
    h('p', { class: 'od-lesson-text' }, l.text),
    h(
      'div',
      { class: 'od-lesson-foot' },
      withCall ? btn(l.call ? `${KIND[l.call.kind] || 'Call'} in ${LANG[l.call.lang] || l.call.lang}` : l.callId, { kind: 'link', on: () => goCall(l.callId) }) : null,
      l.fixed ? h('span', { class: 'muted od-small' }, l.fixedAt ? `Fixed ${when(ms(l.fixedAt))}${l.fixedBy ? ` by ${l.fixedBy}` : ''}` : 'Fixed') : btn('Mark fixed', { kind: 'outline', size: 'sm', icon: 'check', on: (e) => markFixed(l, e.currentTarget) }),
    ),
  );
}

async function markFixed(l, button) {
  if (button) button.disabled = true;
  try {
    await api(`/api/od/desk/lessons/${encodeURIComponent(l.id)}/fixed`, { opId: opId() });
    toast('Marked fixed');
    afterLessonChange(l.callId);
  } catch (err) {
    toast(err.message, 'red');
    if (button) button.disabled = false;
  }
}

/** A lesson was written or fixed: refresh the lists and the open call. */
async function afterLessonChange(callId) {
  try {
    const r = await api('/api/od/desk/lessons');
    view.lessonsOnly = r.lessons || [];
    if (view.learn) view.learn.lessons = view.lessonsOnly;
  } catch {
    /* the stream will catch up */
  }
  const box = document.getElementById('od-lessons');
  if (box) box.replaceWith(lessonsCard());
  if (view.openCall === callId) reloadCall(callId);
  if (view.learn) loadCalls();
}

/* ---------- missed words ---------- */

function missedCard() {
  const groups = view.learn.missed;
  return section(
    'Missed words',
    h('span', { class: 'muted od-small' }, 'Words neither the rules nor Claude understood: add them to the rules'),
    groups.length
      ? h(
          'table',
          { class: 'ops-table compact od-missed-table' },
          h('thead', {}, h('tr', {}, ['When asked for', 'Language', 'Times', 'Examples'].map((t, i) => h('th', { class: i === 2 ? 'num' : '' }, t)))),
          h(
            'tbody',
            {},
            groups.map((g) =>
              h(
                'tr',
                {},
                h('td', {}, h('b', {}, STAGE[g.stage] || words(g.stage))),
                h('td', {}, LANG[g.lang] || g.lang),
                h('td', { class: 'num' }, num(g.count)),
                h(
                  'td',
                  {},
                  h(
                    'ul',
                    { class: 'od-examples' },
                    g.examples.map((x) =>
                      h(
                        'li',
                        {},
                        h('button', { type: 'button', class: 'od-ex', title: 'Open the call', lang: g.lang, on: { click: () => go('ondemand', 'voice', x.callId) } }, `“${x.text}”`),
                        x.en ? h('span', { class: 'od-ex-en' }, x.en) : null,
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted od-p' }, 'Nothing missed in this range.'),
  );
}

/* ---------- export ---------- */

async function exportFile(format) {
  try {
    const res = await fetch(`/api/od/desk/learning/export?format=${format}&range=${view.range}`, { headers: { ...staffHeaders() }, cache: 'no-store' });
    if (!res.ok) throw new Error(`Couldn’t export (${res.status}).`);
    const blob = await res.blob();
    const name = ((res.headers.get('content-disposition') || '').match(/filename="([^"]+)"/) || [])[1] || `carfix-voice-learning.${format}`;
    const a = h('a', { href: URL.createObjectURL(blob), download: name, hidden: true });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast(`Saved ${name}`);
  } catch (err) {
    toast(err.message, 'red');
  }
}

/* ---------- one call ---------- */

const callCache = new Map();

async function openCall(callId) {
  view.openCall = callId;
  const box = h('div', { class: 'ops-drawer od-drawer', id: 'od-call-drawer' }, callCache.has(callId) ? callDrawer(callCache.get(callId)) : h('div', { class: 'ins-loading' }, h('span', { class: 'ins-spinner' }), 'Opening the call…'));
  drawer.open(box, () => {
    view.openCall = null;
    if (location.hash.startsWith(`#ondemand/voice/${encodeURIComponent(callId)}`)) go('ondemand', 'voice');
  });
  await reloadCall(callId, true);
}

/** Fetch the call again; redraw the whole drawer (first time) or only its lessons (keeps what's being typed). */
async function reloadCall(callId, whole = false) {
  let data;
  try {
    data = await api(`/api/od/desk/calls/${encodeURIComponent(callId)}`);
  } catch (err) {
    const box = document.getElementById('od-call-drawer');
    if (box && whole) fill(box, [h('div', { class: 'ops-d-top' }, closeX()), empty('Couldn’t open this call', err.message)]);
    return;
  }
  const first = !callCache.has(callId);
  callCache.set(callId, data);
  if (view.openCall !== callId) return;
  const box = document.getElementById('od-call-drawer');
  if (!box) return;
  const lessons = document.getElementById('od-call-lessons');
  if (whole && (first || !lessons)) fill(box, callDrawer(data));
  else if (lessons) fill(lessons, callLessons(data.lessons));
}

function callDrawer({ call: s, lessons }) {
  const tag = h('select', { class: 'od-select', id: 'od-lesson-tag', 'aria-label': 'Tag' }, Object.entries(TAG).map(([k, t]) => h('option', { value: k, selected: k === suggestTag(s) }, t)));
  const box = h('textarea', { class: 'input', id: 'od-lesson-text', rows: 3, maxlength: 1000, placeholder: 'What should change? For example: add “beech wali” to the Hindi pick words.' });
  const save = btn('Save lesson', { kind: 'primary', size: 'sm' });
  save.addEventListener('click', async () => {
    const t = box.value.trim();
    if (!t) return box.focus();
    save.disabled = true;
    try {
      await api(`/api/od/desk/calls/${encodeURIComponent(s.callId)}/lessons`, { opId: opId(), text: t, tag: tag.value });
      box.value = '';
      toast('Lesson saved');
      afterLessonChange(s.callId);
    } catch (err) {
      toast(err.message, 'red');
    } finally {
      save.disabled = false;
    }
  });
  const facts = [
    ['Caller turns', `${s.turns.caller}: ${s.turns.rules} by rules, ${s.turns.claude} by Claude, ${s.turns.unclear} not understood`],
    ['First words', s.firstWordMs.median ? `median ${secs(s.firstWordMs.median)} · p95 ${secs(s.firstWordMs.p95)}` : null],
    ['Claude', s.claudeTimeouts || s.fallbackReplies ? `${plural(s.claudeTimeouts, 'timeout')} · ${plural(s.fallbackReplies, 'fallback reply', 'fallback replies')}` : 'No timeouts'],
    ['Speech', [s.sttFailures ? plural(s.sttFailures, 'speech-to-text failure') : null, s.browserSpeech ? 'browser speech recognition' : null, s.reconnects ? plural(s.reconnects, 'reconnect') : null].filter(Boolean).join(' · ') || 'No trouble'],
    ['Screen backup', s.screenBackup ? BACKUP[s.screenBackup] || words(s.screenBackup) : null],
    ['Handed over', s.handover ? HANDOVER[s.handover.reason] || words(s.handover.reason) : null],
    ['Again', s.sayAgain || s.silences ? `${plural(s.sayAgain, '“say that again”', '“say that again”s')} · ${plural(s.silences, 'silence')}` : null],
    s.ringReasons && s.ringReasons.length ? ['Rang about', cap(s.ringReasons.map((x) => RING_REASON[x] || words(x)).join(', then '))] : null,
  ];
  return [
    h(
      'div',
      { class: 'ops-d-top' },
      chip(text(OUTCOME, s.outcome), tone(OUTCOME, s.outcome)),
      chip(LANG[s.lang] || s.lang, 'grey'),
      chip(ptsText(s.points), ptsTone(s.points)),
      s.sample ? h('span', { class: 'ins-sample' }, 'Sample') : null,
      h('span', { class: 'ops-d-id' }, s.callId),
      closeX(),
    ),
    h(
      'div',
      { class: 'ops-d-title' },
      h('h2', {}, `${KIND[s.kind] || words(s.kind)}${s.service ? ` · ${SERVICE[s.service]}` : ''}`),
      h('p', {}, [when(ms(s.startedAt)), `${clockText(s.seconds)} long`, `in ${LANG[s.lang] || s.lang}`].join(' · ')),
    ),
    s.jobId ? h('p', { class: 'od-joblink' }, icon('wrench', 16), btn(`Job ${s.jobId}`, { kind: 'link', on: () => go('ondemand', 'jobs', s.jobId) })) : null,
    whyBox(s),
    rows(facts),
    s.missed && s.missed.length ? [label('Missed words'), h('div', { class: 'od-chips' }, s.missed.map((m) => h('span', { class: 'od-missed-chip', lang: m.lang || s.lang, title: `${STAGE[m.stage] || words(m.stage)} · ${m.at ? timeOf(ms(m.at)) : ''}` }, `“${m.text}”`, h('small', {}, STAGE[m.stage] || words(m.stage)))))] : null,
    transcriptBlock(s),
    label('Lessons'),
    h('div', { id: 'od-call-lessons' }, callLessons(lessons)),
    h('div', { class: 'od-lesson-form' }, label('Write a lesson'), box, h('div', { class: 'od-form-row' }, tag, save)),
  ];
}

/** Why a call scored its points (or "A clean call"). */
export function whyBox(s) {
  return s.breakdown && s.breakdown.length
    ? h('div', { class: `ops-box ${s.points >= 5 ? 'red' : 'amber'}` }, h('b', {}, `Why it scored ${ptsText(s.points)}`), h('ul', { class: 'od-reasons' }, s.breakdown.map((r) => h('li', {}, h('span', { class: 'od-pts' }, `+${r.points}`), r.label))))
    : h('div', { class: 'ops-box green' }, h('b', {}, 'A clean call'), h('p', {}, 'Nothing on the points table happened.'));
}

/** The call, line by line: English under each line, how each caller turn was understood, missed words in red. */
export function transcriptBlock(s) {
  const missedTexts = new Set((s.missed || []).map((m) => String(m.text || '').trim()));
  const lane = (t) => (t.lane === 'rules' ? ['Rules', 'green-soft'] : t.lane === 'claude' ? ['Claude', 'blue'] : ['Not understood', 'red']);
  s = { ...s, transcript: s.transcript || [] };
  return [
    label(`The call · ${plural(s.transcript.length, 'line')}`),
    s.transcript.length
      ? h(
          'div',
          { class: 'convo od-convo' },
          s.transcript.map((t) => {
            const caller = t.who === 'caller';
            const missed = caller && (!t.lane || missedTexts.has(String(t.text || '').trim()));
            const [lt, ltone] = lane(t);
            return [
              h('span', { class: 'who' }, caller ? 'Caller' : t.who === 'screen' ? 'Screen' : 'Assistant', caller ? chip(lt, ltone, 'sm od-lane') : null),
              h('div', { class: `bubble ${caller ? 'caller' : ''} ${t.who === 'screen' ? 'od-screen' : ''} ${missed ? 'od-missed' : ''}`.replace(/\s+/g, ' ').trim(), lang: t.who === 'screen' ? 'en' : s.lang }, t.text),
              t.en ? h('div', { class: `bubble-en ${caller ? 'od-en-caller' : ''}`.trim() }, t.en) : null,
            ];
          }),
        )
      : h('p', { class: 'muted' }, 'No transcript saved.'),
  ];
}

export const callLessons = (lessons) => (lessons.length ? h('ul', { class: 'od-lessons' }, lessons.map((l) => lessonItem(l, false))) : h('p', { class: 'muted od-p' }, 'No lesson for this call yet.'));

/** A good first guess for the tag, from what went wrong. */
function suggestTag(s) {
  if (s.turns.unclear) return 'rules_words';
  if (s.sttFailures || s.browserSpeech) return 'speech_to_text';
  if (s.claudeTimeouts || s.firstWordMs.p95 > 2500) return 'speed';
  if (s.screenBackup || s.handover || s.outcome === 'dropped') return 'flow';
  return 'other';
}
